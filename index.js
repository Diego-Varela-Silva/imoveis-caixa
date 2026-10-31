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
const MAX_PRICE = 100000;
const DB_FILE = 'database.json';
const SKIP_OCR = process.argv.includes('--skip-ocr');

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
                if (city === TARGET_CITY && price <= MAX_PRICE && 
                    (modality.includes('Venda Online') || modality.includes('Compra Direta') || modality.includes('Venda Direta Online') || modality.includes('Licitação Aberta'))) {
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

// Abre a página e devolve o texto. Se cair no bloqueio, espera o usuário resolver o desafio na janela.
async function loadPage(page, url, selector) {
    const BLOCK_WAIT_MS = 5 * 60 * 1000;
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
    await page.waitForSelector(selector, { timeout: 10000 }).catch(() => {});
    await new Promise(r => setTimeout(r, 8000));
    let pageText = await page.evaluate(() => document.body.innerText);

    if (isBlockedPage(pageText)) {
        console.log('      Bloqueado pelo anti-bot. Resolva o desafio na janela do Chrome (aguardando até 5 min)...');
        const deadline = Date.now() + BLOCK_WAIT_MS;
        while (isBlockedPage(pageText) && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 5000));
            pageText = await page.evaluate(() => document.body.innerText).catch(() => pageText);
        }
        if (!isBlockedPage(pageText)) {
            // Depois do desafio a Caixa pode não voltar para o imóvel; recarrega para garantir
            if (!page.url().includes('detalhe-imovel')) await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
            await page.waitForSelector(selector, { timeout: 10000 }).catch(() => {});
            await new Promise(r => setTimeout(r, 3000));
            pageText = await page.evaluate(() => document.body.innerText);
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

async function scrapeDetails(imoveis) {
    const browser = await launchBrowser();
    for (let i = 0; i < imoveis.length; i++) {
        const imovel = imoveis[i];
        const isRelativeTimer = imovel.dataFinal.includes('d ') || imovel.dataFinal.includes('h ') || imovel.dataFinal.includes('\n') || imovel.dataFinal.includes('DIAS');
        const needsScrape = imovel.isNew || imovel.dataFinal === 'N/A' || imovel.imagemUrl === '' || imovel.numeroMatricula === 'N/A' || isRelativeTimer || !imovel.proprietarios;
        
        if (!needsScrape) { console.log(`[${i + 1}/${imoveis.length}] Pulando ID: ${imovel.id}`); continue; }
        console.log(`[${i + 1}/${imoveis.length}] Scraping ID: ${imovel.id} ${imovel.isNew ? '(NOVO!)' : '(ATUALIZANDO)'}`);
        
        const page = await browser.newPage();
        try {
            const pageText = await loadPage(page, imovel.link, '.cronometro, #dadosImovel');
            if (isBlockedPage(pageText)) {
                console.log('      Bloqueado pelo anti-bot, mantendo dados anteriores.');
                continue;
            }
            const fullHTML = await page.content();
            const searchIn = pageText + ' ' + fullHTML;

            const editalUrl = await page.evaluate(() => {
                const anchors = Array.from(document.querySelectorAll('a'));
                const edital = anchors.find(a => a.innerText.toLowerCase().includes('edital'));
                return edital ? edital.href : 'N/A';
            });
            imovel.edital = editalUrl;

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

            const imgUrl = await page.evaluate(() => {
                const selectors = ['#imgImovel', '.carousel-inner .active img', '.carousel-inner img', '#nav-img-0', '#dadosImovel img'];
                for (const sel of selectors) {
                    const el = document.querySelector(sel);
                    if (el && el.src && el.src.startsWith('http') && !el.src.includes('seta-')) return el.src;
                }
                const photo = Array.from(document.querySelectorAll('img')).find(i => (i.src.includes('foto') || i.src.includes('img')) && i.src.includes('venda-imoveis'));
                return photo ? photo.src : '';
            });
            if (imgUrl) imovel.imagemUrl = imgUrl;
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
        finally { await page.close(); }
    }
    await browser.close();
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
async function checkAvailabilityOnSite(imoveis) {
    const MODALIDADES = ['Venda Direta Online', 'Venda Online', 'Compra Direta', 'Licitação Aberta'];
    const today = new Date().toLocaleDateString('pt-BR');
    const browser = await launchBrowser();
    const resultados = [];
    for (let i = 0; i < imoveis.length; i++) {
        const imovel = imoveis[i];
        console.log(`[${i + 1}/${imoveis.length}] Verificando no site ID ausente do CSV: ${imovel.id}`);
        const page = await browser.newPage();
        let status = 'unavailable';
        let modalidade = imovel.modalidade;
        let dataFinal = imovel.dataFinal;
        let valores = {};
        try {
            const pageText = await loadPage(page, imovel.link, '#dadosImovel');
            const temDados = await page.evaluate(() => {
                const el = document.querySelector('#dadosImovel');
                return !!(el && el.innerText.trim());
            });
            const modalidadeSite = MODALIDADES.find(m => pageText.includes(m));

            if (isBlockedPage(pageText)) {
                // Bloqueado pelo anti-bot: não dá pra saber, mantém o status anterior
                status = imovel.status;
                console.log(`      Bloqueado pelo anti-bot, mantendo status: ${status}`);
            } else if (temDados && modalidadeSite) {
                status = 'active';
                modalidade = modalidadeSite;
                dataFinal = extractDataFinal(pageText + ' ' + await page.content()) || dataFinal;
                valores = extractValores(pageText);
                console.log(`      Disponível no site (${modalidadeSite}, até ${dataFinal}).`);
            } else {
                console.log('      Não encontrado no site, marcando como indisponível.');
            }
        } catch (error) {
            status = imovel.status;
            console.error(`      Erro ao verificar ${imovel.id}: ${error.message}. Mantendo status: ${status}`);
        } finally { await page.close(); }
        const atualizado = { ...imovel, ...valores, status, modalidade, dataFinal, isNew: false };
        if (status === 'active') atualizado.historicoValores = registrarHistorico(atualizado, imovel.historicoValores, today);
        resultados.push(atualizado);
    }
    await browser.close();
    return resultados;
}

async function main() {
    try {
        const db = loadDatabase();
        const imoveisAtuais = await downloadAndFilterCSV();
        
        if (imoveisAtuais.length > 0) {
            await scrapeDetails(imoveisAtuais);
        }

        const idsAtuais = new Set(imoveisAtuais.map(i => i.id));
        
        // Quem não está no CSV atual é conferido no site antes de virar indisponível
        const ausentesDoCSV = db.filter(item => !idsAtuais.has(item.id));
        const imoveisAusentes = ausentesDoCSV.length > 0 ? await checkAvailabilityOnSite(ausentesDoCSV) : [];

        // Junta tudo e ordena por ID ascendente (facilita comparação via git diff)
        const bancoFinal = [...imoveisAtuais, ...imoveisAusentes]
            .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : BigInt(a.id) > BigInt(b.id) ? 1 : 0));

        const totalAtivos = bancoFinal.filter(i => i.status === 'active').length;
        fs.writeFileSync(DB_FILE, JSON.stringify(bancoFinal, null, 2));
        console.log(`Done! Database updated. Total: ${bancoFinal.length} (Ativos: ${totalAtivos}, Indisponíveis: ${bancoFinal.length - totalAtivos})`);
    } catch (error) { console.error('Execution failed:', error); }
}
main();
