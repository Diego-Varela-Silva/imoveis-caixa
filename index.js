const axios = require('axios');
const csv = require('csv-parser');
const iconv = require('iconv-lite');
const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const pdfParse = require('pdf-parse');
const tesseract = require('node-tesseract-ocr');
const { execSync } = require('child_process');

const CSV_URL = 'https://venda-imoveis.caixa.gov.br/listaweb/Lista_imoveis_PR.csv';
const TARGET_CITY = 'LONDRINA';
const DB_FILE = 'database.json';
const SKIP_OCR = process.argv.includes('--skip-ocr');
const GEOCODE_ONLY = process.argv.includes('--geocode-only');
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
// A política do Nominatim exige um User-Agent identificável e no máximo 1 requisição por segundo
const NOMINATIM_HEADERS = { 'User-Agent': 'imoveis-caixa-londrina/1.0 (uso pessoal)' };
const NOMINATIM_DELAY_MS = 1100;
// Quantas abas do Chrome acessam o site da Caixa ao mesmo tempo (--concurrency=N). Mais abas = mais rápido,
// mas também mais chance de cair no anti-bot.
const CONCURRENCY = Math.max(1, parseInt((process.argv.find(a => a.startsWith('--concurrency=')) || '').split('=')[1], 10) || 1);

function loadDatabase() {
    if (fs.existsSync(DB_FILE)) {
        try {
            return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
        } catch (e) {
            console.error('Erro ao ler database.json, iniciando novo banco.');
            return [];
        }
    }
    return [];
}

async function extractOwnerInfoFromPDF(url, id) {
    try {
        console.log(`   Processando Matrícula: ${id}.pdf`);
        const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 30000 });
        const buffer = Buffer.from(response.data);
        
        let extractedText = '';
        
        // 1. Tenta extração de texto direto (PDF pesquisável)
        const pdfData = await pdfParse(buffer).catch(() => null);
        if (pdfData && pdfData.text && pdfData.text.trim().length > 500) {
            extractedText = pdfData.text;
            console.log('      Texto direto extraído.');
        } 
        
        // 2. OCR via Tesseract (Binary)
        if (extractedText.length < 2000) {
            console.log('      Iniciando OCR via Tesseract...');
            const tmpPdf = path.join(__dirname, `tmp_${id}.pdf`);
            const tmpImgBase = path.join(__dirname, `tmp_${id}_img`);
            fs.writeFileSync(tmpPdf, buffer);
            
            try {
                // Usa 'pdftoppm' (do poppler) para converter PDF para imagem de alta qualidade
                // -png: formato png, -r 300: 300 DPI, -singlefile (opcional, mas aqui queremos as primeiras páginas)
                // Vamos pegar as primeiras 2 páginas.
                execSync(`pdftoppm -png -r 300 -f 1 -l 2 "${tmpPdf}" "${tmpImgBase}"`);
                
                const files = fs.readdirSync(__dirname).filter(f => f.startsWith(`tmp_${id}_img`) && f.endsWith('.png'));
                
                for (const file of files) {
                    const filePath = path.join(__dirname, file);
                    const text = await tesseract.recognize(filePath, {
                        lang: 'por',
                        oem: 1,
                        psm: 3,
                    });
                    extractedText += '\n' + text;
                    fs.unlinkSync(filePath);
                }
                console.log(`      OCR concluído (${files.length} páginas).`);
            } catch (e) {
                console.log(`      Erro no OCR/Conversão: ${e.message}`);
            } finally {
                if (fs.existsSync(tmpPdf)) fs.unlinkSync(tmpPdf);
            }
        }

        if (!extractedText) return null;

        const owners = [];
        // Normaliza o texto removendo quebras de linha e excesso de espaços para o regex
        const normalizedText = extractedText.replace(/\s+/g, ' ');

        // Regex mais agressivo: permite espaços, pontos opcionais e traços entre os números
        const docRegex = /(\d{3}[\s.]?\d{3}[\s.]?\d{3}[\s.-]?\d{2}|\d{2}[\s.]?\d{3}[\s.]?\d{3}[\s./]?\d{4}[\s.-]?\d{2})/g;
        let match;
        const seenDocs = new Set();

        while ((match = docRegex.exec(normalizedText)) !== null) {
            let doc = match[1].trim();
            const cleanDoc = doc.replace(/[\s.-]/g, '');
            
            if (seenDocs.has(cleanDoc) || cleanDoc === '00000000000' || cleanDoc.length < 11) continue;
            seenDocs.add(cleanDoc);

            const startIndex = Math.max(0, match.index - 350);
            const context = normalizedText.substring(startIndex, match.index);
            const cleanContext = context.trim();
            
            owners.push({
                documento: doc,
                contexto: cleanContext.slice(-300)
            });
        }
        
        return owners.length > 0 ? owners : null;
    } catch (error) {
        console.log(`      Erro na matrícula: ${error.message}`);
        return null;
    }
}

async function downloadAndFilterCSV() {
    console.log('Downloading and filtering CSV...');
    const db = loadDatabase();
    const today = new Date().toLocaleDateString('pt-BR');
    const response = await axios.get(CSV_URL, { responseType: 'arraybuffer' });
    const content = iconv.decode(Buffer.from(response.data), 'iso-8859-1');
    const lines = content.split('\n');
    const csvContent = lines.slice(2).join('\n');
    const results = [];
    return new Promise((resolve, reject) => {
        const stream = require('stream');
        const bufferStream = new stream.PassThrough();
        bufferStream.end(csvContent);
        bufferStream
            .pipe(csv({ separator: ';' }))
            .on('data', (data) => {
                const getVal = (search) => {
                    const key = Object.keys(data).find(k => k.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").includes(search.toLowerCase()));
                    return data[key] || '';
                };
                const city = getVal('Cidade').trim().toUpperCase();
                const modality = getVal('Modalidade').trim();
                const priceStr = getVal('Preco').replace(/\./g, '').replace(',', '.');
                const price = parseFloat(priceStr);
                if (city === TARGET_CITY && 
                    (modality.includes('Venda Online') || modality.includes('Compra Direta') || modality.includes('Venda Direta Online') || modality.includes('Licitação Aberta') || modality.includes('Leilão SFI'))) {
                    const id = getVal('imovel').trim();
                    const valAvalStr = getVal('avaliacao').replace(/\./g, '').replace(',', '.');
                    const valAval = parseFloat(valAvalStr);
                    const discountValue = valAval - price;
                    const discountTax = getVal('Desconto').replace(',', '.');
                    const desc = getVal('Descri').trim();
                    const typeMatch = desc.match(/^([^,]+)/);
                    const type = typeMatch ? typeMatch[1].trim() : 'N/A';
                    const areaTotalMatch = desc.match(/(\d+[.,]\d+)\s*de\s*área\s*total/i);
                    const areaPrivMatch = desc.match(/(\d+[.,]\d+)\s*de\s*área\s*privativa/i);
                    const areaTerrenoMatch = desc.match(/(\d+[.,]\d+)\s*de\s*área\s*do\s*terreno/i);
                    const quartosMatch = desc.match(/(\d+)\s*qto\(s\)/i);
                    const garagemMatch = desc.match(/(\d+)\s*vaga\(s\)/i);
                    const existing = db.find(item => item.id === id);
                    const matriculaUrl = `https://venda-imoveis.caixa.gov.br/editais/matricula/${getVal('UF').trim()}/${id}.pdf`;
                    results.push({
                        id: id, uf: getVal('UF').trim(), cidade: city, bairro: getVal('Bairro').trim(), endereco: getVal('Endere').trim(),
                        tipo: type, areaTotal: areaTotalMatch ? areaTotalMatch[1] : '0.00', areaPrivativa: areaPrivMatch ? areaPrivMatch[1] : '0.00',
                        areaTerreno: areaTerrenoMatch ? areaTerrenoMatch[1] : '0.00', quartos: quartosMatch ? quartosMatch[1] : '0', garagem: garagemMatch ? garagemMatch[1] : '0',
                        preco: price, valorAvaliacao: valAval, valorDesconto: discountValue, taxaDesconto: discountTax, descricao: desc, modalidade: modality, link: getVal('Link').trim(),
                        dataFinal: existing ? existing.dataFinal : 'N/A', processo: existing ? existing.processo : 'N/A', iptuDivida: existing ? existing.iptuDivida : 'N/A',
                        edital: existing ? existing.edital : 'N/A', averbacaoLeiloes: existing ? existing.averbacaoLeiloes : 'N/A',
                        imagemUrl: existing ? existing.imagemUrl : '', matriculaUrl: matriculaUrl, numeroMatricula: existing ? existing.numeroMatricula : 'N/A',
                        inscricaoImobiliaria: existing ? existing.inscricaoImobiliaria : 'N/A', proprietarios: existing ? existing.proprietarios : null,
                        geo: existing ? existing.geo : undefined,
                        dataLeilao1: existing ? existing.dataLeilao1 : undefined, dataLeilao2: existing ? existing.dataLeilao2 : undefined,
                        valorMinimoLeilao1: existing ? existing.valorMinimoLeilao1 : undefined, valorMinimoLeilao2: existing ? existing.valorMinimoLeilao2 : undefined,
                        dataDescoberta: existing ? existing.dataDescoberta : today, isNew: !existing,
                        historicoValores: registrarHistorico({ preco: price, valorAvaliacao: valAval, taxaDesconto: discountTax, modalidade: modality }, existing && existing.historicoValores, today),
                        status: 'active'
                    });
                }
            })
            .on('end', () => resolve(results))
            .on('error', (err) => reject(err));
    });
}

// Página de bloqueio do anti-bot (Radware) da Caixa
function isBlockedPage(pageText) {
    return /comportamento malicioso|Bot Manager|CAPTCHA/i.test(pageText);
}

// Usa o Chrome instalado, visível, com um perfil próprio que guarda os cookies entre execuções.
// Assim o anti-bot da Caixa trata o acesso como um navegador normal.
function launchBrowser() {
    const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    return puppeteer.launch({
        headless: false,
        defaultViewport: null,
        executablePath: fs.existsSync(chromePath) ? chromePath : undefined,
        userDataDir: path.join(__dirname, '.chrome-profile'),
    });
}

// Abre uma aba que não baixa imagens, fontes nem mídia. A URL da foto continua no HTML (atributo src),
// então a extração não muda; só a página carrega mais rápido.
async function newLightPage(browser) {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', (req) => {
        if (req.isInterceptResolutionHandled()) return;
        if (['image', 'font', 'media'].includes(req.resourceType())) req.abort().catch(() => {});
        else req.continue().catch(() => {});
    });
    return page;
}

// Roda worker(page, item, i) sobre a lista com N abas em paralelo; cada aba é reaproveitada entre os itens
async function runPool(browser, items, concurrency, worker) {
    let next = 0;
    const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        const page = await newLightPage(browser);
        try {
            while (next < items.length) {
                const i = next++;
                await worker(page, items[i], i);
            }
        } finally { await page.close().catch(() => {}); }
    });
    await Promise.all(runners);
}

const UNAVAILABLE_REGEX = /não está mais disponível para venda/i;

// Momento em que alguma aba passou pelo desafio do anti-bot: as outras abas bloqueadas recarregam
let lastUnblockAt = 0;

// A página de detalhe é estática: fica pronta assim que #dadosImovel tem conteúdo. Espera isso
// (ou a página de bloqueio/indisponível) em vez de um tempo fixo.
async function waitPageReady(page, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const ready = await page.evaluate(() => {
            const dados = document.querySelector('#dadosImovel');
            const text = document.body ? document.body.innerText : '';
            return !!(dados && dados.innerText.trim())
                || /comportamento malicioso|Bot Manager|CAPTCHA|não está mais disponível para venda/i.test(text);
        }).catch(() => false); // a página pode estar navegando (ex: redirect do anti-bot)
        if (ready) return;
        await new Promise(r => setTimeout(r, 250));
    }
}

// Abre a página e devolve o texto. Se cair no bloqueio, espera o usuário resolver o desafio na janela.
async function loadPage(page, url) {
    const BLOCK_WAIT_MS = 5 * 60 * 1000;
    const goto = async () => {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await waitPageReady(page, 15000);
        return page.evaluate(() => document.body.innerText);
    };
    let pageText = await goto();

    if (isBlockedPage(pageText)) {
        console.log('      Bloqueado pelo anti-bot. Resolva o desafio na janela do Chrome (aguardando até 5 min)...');
        const blockedAt = Date.now();
        const deadline = blockedAt + BLOCK_WAIT_MS;
        while (isBlockedPage(pageText) && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 5000));
            // Desafio resolvido em outra aba: o cookie vale para todas, basta recarregar esta
            if (lastUnblockAt > blockedAt) { pageText = await goto().catch(() => pageText); continue; }
            pageText = await page.evaluate(() => document.body.innerText).catch(() => pageText);
        }
        if (!isBlockedPage(pageText)) {
            lastUnblockAt = Date.now();
            // Depois do desafio a Caixa pode não voltar para o imóvel; recarrega para garantir
            if (!page.url().includes('detalhe-imovel')) pageText = await goto();
            else {
                await waitPageReady(page, 15000);
                pageText = await page.evaluate(() => document.body.innerText);
            }
        }
    }
    return pageText;
}

// Extrai a data de encerramento da página de detalhe. Os padrões com rótulo vêm primeiro:
// uma data solta pode ser outra coisa, como "Edital publicado (27/10/2026 14:53:27)".
function extractDataFinal(searchIn) {
    // Licitação Aberta / Leilão: "Data da Licitação Aberta - 26/10/2026 - 10h00", "Data do 1º Leilão - ..."
    const leilaoMatch = searchIn.match(/Data d[ao] (?:Licita\S+ Aberta|\d*\S? ?Leil\S+)\s*-\s*(\d{2}\/\d{2}\/\d{4})\s*-\s*(\d{2})h(\d{2})/i);
    if (leilaoMatch) return `${leilaoMatch[1]} ${leilaoMatch[2]}:${leilaoMatch[3]}:00`;

    const labeledRegexes = [
        /carregaContador[\s\S]{0,200}?(\d{2}\/\d{2}\/\d{4}\s*\d{2}:\d{2}:\d{2})/,
        /Venda online encerrada[\s\S]{0,200}?(\d{2}\/\d{2}\/\d{4}\s*\d{2}:\d{2}:\d{2})/i,
        /Fim da [Dd]isputa:\s*(\d{2}\/\d{2}\/\d{4}\s*\d{2}:\d{2}:\d{2})/i,
        /Encerramento:\s*(\d{2}\/\d{2}\/\d{4}\s*\d{2}:\d{2}:\d{2})/i,
        /Data final do leilão:\s*(\d{2}\/\d{2}\/\d{4}\s*\d{2}:\d{2}:\d{2})/i,
        /Data final:\s*(\d{2}\/\d{2}\/\d{4})/i
    ];
    for (const reg of labeledRegexes) {
        const match = searchIn.match(reg);
        if (match) return match[1].trim();
    }

    // Último recurso: data solta, ignorando a data de publicação do edital
    const semEdital = searchIn.replace(/Edital publicado[^)]*\)/gi, '');
    const looseMatch = semEdital.match(/(\d{2}\/\d{2}\/\d{4}\s*\d{2}:\d{2}:\d{2})/) || semEdital.match(/(\d{2}\/\d{2}\/\d{4}\s*\d{2}:\d{2})/);
    return looseMatch ? looseMatch[1].trim() : null;
}

// Só conta como foto uma imagem da pasta /fotos/ da Caixa; ícones da página não valem
function isFotoUrl(url) {
    return /\/fotos\//i.test(url || '');
}

// Leilão SFI: "Data do 1º Leilão - 01/12/2026 - 10h00" e "Valor mínimo de venda 2º Leilão: R$ 125.095,15"
function extractLeiloesSFI(pageText) {
    const toNumber = (str) => parseFloat(str.replace(/\./g, '').replace(',', '.'));
    const leiloes = {};
    for (const n of [1, 2]) {
        const data = pageText.match(new RegExp(`Data do ${n}\\S? ?Leil\\S+\\s*-\\s*(\\d{2}\\/\\d{2}\\/\\d{4})\\s*-\\s*(\\d{2})h(\\d{2})`, 'i'));
        const valor = pageText.match(new RegExp(`Valor m\\S+nimo de venda ${n}\\S? ?Leil\\S+:\\s*R\\$\\s*([\\d.,]+)`, 'i'));
        if (data) leiloes[`dataLeilao${n}`] = `${data[1]} ${data[2]}:${data[3]}:00`;
        if (valor) leiloes[`valorMinimoLeilao${n}`] = toNumber(valor[1]);
    }
    return leiloes;
}

function needsScrape(imovel) {
    const isRelativeTimer = imovel.dataFinal.includes('d ') || imovel.dataFinal.includes('h ') || imovel.dataFinal.includes('\n') || imovel.dataFinal.includes('DIAS');
    return imovel.isNew || imovel.dataFinal === 'N/A' || !isFotoUrl(imovel.imagemUrl) || imovel.numeroMatricula === 'N/A' || isRelativeTimer || !imovel.proprietarios
        || (imovel.modalidade.includes('Leilão SFI') && !imovel.dataLeilao1);
}

async function scrapeDetails(browser, imoveis, { force = false } = {}) {
    const pendentes = imoveis.filter(i => force || needsScrape(i));
    console.log(`Detalhes: ${pendentes.length} de ${imoveis.length} imóveis precisam de scraping (${CONCURRENCY} abas em paralelo).`);
    await runPool(browser, pendentes, CONCURRENCY, async (page, imovel, i) => {
        console.log(`[${i + 1}/${pendentes.length}] Scraping ID: ${imovel.id} ${imovel.isNew ? '(NOVO!)' : '(ATUALIZANDO)'}`);
        try {
            const pageText = await loadPage(page, imovel.link);
            if (isBlockedPage(pageText)) {
                console.log(`      ${imovel.id}: bloqueado pelo anti-bot, mantendo dados anteriores.`);
                return;
            }
            const fullHTML = await page.content();
            const searchIn = pageText + ' ' + fullHTML;

            const editalUrl = await page.evaluate(() => {
                const anchors = Array.from(document.querySelectorAll('a'));
                const edital = anchors.find(a => a.innerText.toLowerCase().includes('edital'));
                return edital ? edital.href : 'N/A';
            });
            imovel.edital = editalUrl;

            if (imovel.modalidade.includes('Leilão SFI')) Object.assign(imovel, extractLeiloesSFI(pageText));

            const dataFinal = extractDataFinal(searchIn);
            if (dataFinal) imovel.dataFinal = dataFinal;
            else {
                const timerMatch = searchIn.match(/Tempo restante:\s*([\s\S]+?)(?=Endereço|Endere|Página|$)/i);
                if (timerMatch) {
                    let dateStr = timerMatch[1].trim();
                    if (dateStr.toUpperCase().includes('DIAS')) {
                        const days = dateStr.match(/(\d+)\s*DIAS/i);
                        const hours = dateStr.match(/(\d+)\s*HORAS/i);
                        const mins = dateStr.match(/(\d+)\s*MINUTOS/i);
                        if (days || hours || mins) imovel.dataFinal = `${days ? days[1]+'d ' : ''}${hours ? hours[1]+'h ' : ''}${mins ? mins[1]+'m ' : ''}`.trim();
                    }
                }
            }

            const procRegexes = [/Processo:\s*(\d+[\d.-]+)/i, /nº\s*(\d{7}-\d{2}\.\d{4}\.\d\.\d{2}\.\d{4})/i];
            for (const reg of procRegexes) {
                const match = searchIn.match(reg);
                if (match) { imovel.processo = match[1] || match[0]; break; }
            }

            imovel.iptuDivida = await page.evaluate(() => {
                const combined = Array.from(document.querySelectorAll('#dadosImovel, #informacoes')).map(el => el.innerText).join(' ');
                const keywords = ['IPTU', 'dívida', 'débito', 'condomínio'];
                const sents = combined.split('\n').filter(s => keywords.some(k => s.toLowerCase().includes(k.toLowerCase())));
                return sents.map(s => s.trim()).join(' | ').slice(0, 800);
            });

            const averbMatch = searchIn.match(/Averbação dos leilões negativos:\s*([^|.\n]+)/i);
            if (averbMatch) imovel.averbacaoLeiloes = averbMatch[1].trim();

            // As fotos ficam em /fotos/ (#preview e #thumbnails). Outras imagens da página são ícones
            // (ex: venda-online/images/icon-condicoes.jpg), então só aceita URLs de /fotos/.
            const imgUrl = await page.evaluate(() => {
                const isFoto = (img) => img && img.src && /\/fotos\//i.test(img.src);
                const preferidas = ['#preview', '#thumbnails img'].map(sel => document.querySelector(sel));
                const foto = preferidas.find(isFoto) || Array.from(document.querySelectorAll('img')).find(isFoto);
                return foto ? foto.src : '';
            });
            imovel.imagemUrl = imgUrl;
// Matrícula/Inscrição
    const mMatch = searchIn.match(/Matrícula\(s\):\s*(\d+)/i) || searchIn.match(/Matrícula:\s*(\d+)/i);
    if (mMatch) imovel.numeroMatricula = mMatch[1];
    const iMatch = searchIn.match(/Inscrição imobiliária:\s*([\d.]+)/i) || searchIn.match(/Inscrição:\s*([\d.]+)/i);
    if (iMatch) imovel.inscricaoImobiliaria = iMatch[1];

    // OCR e Matrícula - Só executa se NÃO houver o flag --skip-ocr
    if (!SKIP_OCR && imovel.matriculaUrl && imovel.matriculaUrl !== 'N/A') {
        imovel.proprietarios = await extractOwnerInfoFromPDF(imovel.matriculaUrl, imovel.id);
    }
} catch (error) { console.error(`Error ${imovel.id}: ${error.message}`); }
    });
}

// Lê os valores da página de detalhe:
// "Valor de avaliação: R$ 115.000,00" e "Valor mínimo de venda: R$ 65.921,81 ( desconto de 42,68%)"
function extractValores(pageText) {
    const toNumber = (str) => parseFloat(str.replace(/\./g, '').replace(',', '.'));
    const avalMatch = pageText.match(/Valor de avalia\S+:\s*R\$\s*([\d.,]+)/i);
    const vendaMatch = pageText.match(/Valor m\S+nimo de venda:\s*R\$\s*([\d.,]+)\s*\(\s*desconto de\s*([\d,]+)\s*%/i);
    if (!avalMatch || !vendaMatch) return {};
    const valorAvaliacao = toNumber(avalMatch[1]);
    const preco = toNumber(vendaMatch[1]);
    return { preco, valorAvaliacao, valorDesconto: valorAvaliacao - preco, taxaDesconto: vendaMatch[2].replace(',', '.') };
}

// Acrescenta uma entrada ao histórico quando preço, avaliação ou modalidade mudam
function registrarHistorico(imovel, historicoAnterior, data) {
    const historico = [...(historicoAnterior || [])];
    const ultimo = historico[historico.length - 1];
    if (!ultimo || ultimo.preco !== imovel.preco || ultimo.valorAvaliacao !== imovel.valorAvaliacao || ultimo.modalidade !== imovel.modalidade) {
        historico.push({ data, preco: imovel.preco, valorAvaliacao: imovel.valorAvaliacao, taxaDesconto: imovel.taxaDesconto, modalidade: imovel.modalidade });
    }
    return historico;
}

// O CSV da Caixa às vezes omite imóveis que continuam à venda no site (ex: Licitação Aberta reaberta).
// Antes de marcar como indisponível, confere a página de detalhe.
async function checkAvailabilityOnSite(browser, imoveis) {
    const MODALIDADES = ['Venda Direta Online', 'Venda Online', 'Compra Direta', 'Licitação Aberta', 'Leilão SFI - Edital Único'];
    const today = new Date().toLocaleDateString('pt-BR');
    const resultados = new Array(imoveis.length);
    await runPool(browser, imoveis, CONCURRENCY, async (page, imovel, i) => {
        let status = 'unavailable';
        let modalidade = imovel.modalidade;
        let dataFinal = imovel.dataFinal;
        let valores = {};
        let msg;
        try {
            const pageText = await loadPage(page, imovel.link);
            const temDados = await page.evaluate(() => {
                const el = document.querySelector('#dadosImovel');
                return !!(el && el.innerText.trim());
            });
            const modalidadeSite = MODALIDADES.find(m => pageText.includes(m));

            if (isBlockedPage(pageText)) {
                // Bloqueado pelo anti-bot: não dá pra saber, mantém o status anterior
                status = imovel.status;
                msg = `bloqueado pelo anti-bot, mantendo status: ${status}`;
            } else if (temDados && modalidadeSite && !UNAVAILABLE_REGEX.test(pageText)) {
                status = 'active';
                modalidade = modalidadeSite;
                dataFinal = extractDataFinal(pageText + ' ' + await page.content()) || dataFinal;
                valores = extractValores(pageText);
                msg = `disponível no site (${modalidadeSite}, até ${dataFinal}).`;
            } else {
                msg = 'não encontrado no site, marcando como indisponível.';
            }
        } catch (error) {
            status = imovel.status;
            msg = `erro ao verificar: ${error.message}. Mantendo status: ${status}`;
        }
        console.log(`[${i + 1}/${imoveis.length}] Ausente do CSV ${imovel.id}: ${msg}`);
        const atualizado = { ...imovel, ...valores, status, modalidade, dataFinal, isNew: false };
        if (status === 'active') atualizado.historicoValores = registrarHistorico(atualizado, imovel.historicoValores, today);
        resultados[i] = atualizado;
    });
    return resultados;
}

// "RUA SAMPAIO VIDAL, N. 183, QD 02 TERRAS N 20" -> { rua: "RUA SAMPAIO VIDAL", numero: "183" }
function parseEndereco(endereco) {
    const partes = (endereco || '').split(',').map(p => p.trim());
    const numeroMatch = (partes[1] || '').match(/^N\.?\s*(\d+)/i);
    return { rua: partes[0] || '', numero: numeroMatch ? numeroMatch[1] : '' };
}

async function nominatimSearch(params) {
    await new Promise(r => setTimeout(r, NOMINATIM_DELAY_MS));
    const response = await axios.get(NOMINATIM_URL, {
        params: { format: 'jsonv2', limit: 1, countrycodes: 'br', ...params },
        headers: NOMINATIM_HEADERS,
        timeout: 20000,
    });
    const hit = response.data && response.data[0];
    return hit ? { lat: parseFloat(hit.lat), lon: parseFloat(hit.lon) } : null;
}

// Tenta do mais preciso para o menos preciso: endereço com número, só a rua, só o bairro
async function geocodeImovel(imovel) {
    const { rua, numero } = parseEndereco(imovel.endereco);
    const cidade = imovel.cidade;
    const base = { city: cidade, state: 'Paraná', country: 'Brasil' };
    const tentativas = [];
    if (rua && numero) tentativas.push({ precisao: 'endereco', params: { ...base, street: `${numero} ${rua}` } });
    if (rua) tentativas.push({ precisao: 'rua', params: { ...base, street: rua } });

    for (const t of tentativas) {
        const hit = await nominatimSearch(t.params);
        if (hit) return { ...hit, precisao: t.precisao };
    }

    // Ruas novas (loteamentos) costumam não existir no OpenStreetMap, mas têm CEP nos Correios
    const cepHit = await geocodePorCEP(imovel, rua).catch(() => null);
    if (cepHit) return cepHit;

    if (imovel.bairro) {
        const hit = await nominatimSearch({ q: `${imovel.bairro}, ${cidade}, Paraná, Brasil` });
        if (hit) return { ...hit, precisao: 'bairro' };
    }
    return null;
}

const semAcento = (str) => (str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim();

// Fallback: ViaCEP (nome da rua -> CEP) + AwesomeAPI (CEP -> coordenadas). Ambos gratuitos e sem chave.
// A precisão é a do CEP: em rua pequena é a própria rua; em avenida longa pode cair algumas quadras ao lado.
async function geocodePorCEP(imovel, rua) {
    // O ViaCEP busca melhor sem o tipo do logradouro ("RUA", "AVENIDA"...)
    const nome = rua.replace(/^(RUA|R\.|AVENIDA|AV\.?|RODOVIA|ESTRADA|TRAVESSA|ALAMEDA|PRACA|PRAÇA)\s+/i, '').trim();
    if (nome.length < 3) return null;
    const buscarCEPs = async (termo) => {
        const resp = await axios.get(
            `https://viacep.com.br/ws/${encodeURIComponent(imovel.uf)}/${encodeURIComponent(imovel.cidade)}/${encodeURIComponent(termo)}/json/`,
            { timeout: 20000 }
        );
        return Array.isArray(resp.data) ? resp.data : [];
    };
    const doBairro = (c) => semAcento(c.bairro) === semAcento(imovel.bairro);

    // 1ª tentativa: nome completo; com vários CEPs para o mesmo nome, prefere o do bairro do imóvel
    let ceps = await buscarCEPs(nome);
    let escolhido = ceps.find(doBairro) || ceps[0];

    // 2ª tentativa: sem a primeira palavra, que costuma ser título escrito diferente nos Correios
    // (ex: "EXCOMBATENTE ALTINO..." x "Ex-Combatente Altino..."). Só aceita se o bairro bater.
    const semPrimeira = nome.split(/\s+/).slice(1).join(' ');
    if (!escolhido && semPrimeira.length >= 3 && semPrimeira.includes(' ')) {
        await new Promise(r => setTimeout(r, NOMINATIM_DELAY_MS));
        ceps = await buscarCEPs(semPrimeira);
        escolhido = ceps.find(doBairro);
    }
    if (!escolhido) return null;
    const cep = escolhido.cep.replace(/\D/g, '');

    await new Promise(r => setTimeout(r, NOMINATIM_DELAY_MS));
    const awesome = await axios.get(`https://cep.awesomeapi.com.br/json/${cep}`, { timeout: 20000 });
    const lat = parseFloat(awesome.data && awesome.data.lat);
    const lon = parseFloat(awesome.data && awesome.data.lng);
    if (isNaN(lat) || isNaN(lon)) return null;
    return { lat, lon, precisao: 'cep', cep: escolhido.cep };
}

// Só consulta imóveis sem coordenadas ou cujo endereço mudou desde a última consulta
async function geocodeImoveis(imoveis) {
    // Os não encontrados são tentados de novo a cada execução (são poucos e os fallbacks podem mudar)
    const pendentes = imoveis.filter(i => !i.geo || i.geo.precisao === 'nao-encontrado' || i.geo.endereco !== `${i.endereco} | ${i.bairro} | ${i.cidade}`);
    if (pendentes.length === 0) return;
    console.log(`Geocodificando ${pendentes.length} imóveis via OpenStreetMap (Nominatim)...`);
    for (let i = 0; i < pendentes.length; i++) {
        const imovel = pendentes[i];
        const endereco = `${imovel.endereco} | ${imovel.bairro} | ${imovel.cidade}`;
        try {
            const hit = await geocodeImovel(imovel);
            imovel.geo = hit ? { ...hit, endereco } : { lat: null, lon: null, precisao: 'nao-encontrado', endereco };
            console.log(`[${i + 1}/${pendentes.length}] ${imovel.id}: ${imovel.geo.precisao}`);
        } catch (error) {
            // Erro de rede: não grava nada, tenta de novo na próxima execução
            console.log(`[${i + 1}/${pendentes.length}] ${imovel.id}: erro (${error.message})`);
        }
    }
}

async function main() {
    if (GEOCODE_ONLY) {
        const db = loadDatabase();
        await geocodeImoveis(db);
        fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
        console.log('Coordenadas atualizadas.');
        return;
    }

    try {
        const db = loadDatabase();
        const imoveisAtuais = await downloadAndFilterCSV();
        
        const idsAtuais = new Set(imoveisAtuais.map(i => i.id));
        // Quem não está no CSV atual é conferido no site antes de virar indisponível
        const ausentesDoCSV = db.filter(item => !idsAtuais.has(item.id));

        // Um único Chrome para as duas etapas, aberto só se houver algo para acessar no site
        let imoveisAusentes = [];
        if (imoveisAtuais.some(needsScrape) || ausentesDoCSV.length > 0) {
            const browser = await launchBrowser();
            try {
                await scrapeDetails(browser, imoveisAtuais);
                if (ausentesDoCSV.length > 0) imoveisAusentes = await checkAvailabilityOnSite(browser, ausentesDoCSV);
            } finally { await browser.close(); }
        }

        // Junta tudo e ordena por ID ascendente (facilita comparação via git diff)
        const bancoFinal = [...imoveisAtuais, ...imoveisAusentes]
            .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));

        await geocodeImoveis(bancoFinal);

        const totalAtivos = bancoFinal.filter(i => i.status === 'active').length;
        fs.writeFileSync(DB_FILE, JSON.stringify(bancoFinal, null, 2));
        console.log(`Done! Database updated. Total: ${bancoFinal.length} (Ativos: ${totalAtivos}, Indisponíveis: ${bancoFinal.length - totalAtivos})`);
    } catch (error) { console.error('Execution failed:', error); }
}
if (require.main === module) main();

module.exports = { launchBrowser, scrapeDetails, checkAvailabilityOnSite };
