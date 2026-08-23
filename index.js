const axios = require('axios');
const csv = require('csv-parser');
const iconv = require('iconv-lite');
const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const pdf = require('pdf-parse');

const CSV_URL = 'https://venda-imoveis.caixa.gov.br/listaweb/Lista_imoveis_PR.csv';
const TARGET_CITY = 'LONDRINA';
const MAX_PRICE = 100000;
const OUTPUT_FILE = 'output.json';
const DB_FILE = 'database.json';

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

async function extractOwnerInfoFromPDF(url) {
    try {
        console.log(`   Lendo PDF: ${url.split('/').pop()}`);
        const response = await axios.get(url, { responseType: 'arraybuffer', timeout: 15000 });
        const data = await pdf(response.data);
        const text = data.text;
        const owners = [];
        const cpfRegex = /(\d{3}\.\d{3}\.\d{3}-\d{2})/g;
        let match;
        const seenCpfs = new Set();
        while ((match = cpfRegex.exec(text)) !== null) {
            const cpf = match[1];
            if (seenCpfs.has(cpf)) continue;
            seenCpfs.add(cpf);
            const startIndex = Math.max(0, match.index - 150);
            const context = text.substring(startIndex, match.index);
            const cleanContext = context.replace(/\n/g, ' ').trim();
            owners.push({ cpf: cpf, contexto: cleanContext.slice(-100) });
        }
        return owners.length > 0 ? owners : null;
    } catch (error) { return null; }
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
                if (city === TARGET_CITY && price <= MAX_PRICE && (modality.includes('Venda Online') || modality.includes('Compra Direta') || modality.includes('Venda Direta Online'))) {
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
                        dataDescoberta: existing ? existing.dataDescoberta : today, isNew: !existing
                    });
                }
            })
            .on('end', () => resolve(results))
            .on('error', (err) => reject(err));
    });
}

async function scrapeDetails(imoveis) {
    const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    for (let i = 0; i < imoveis.length; i++) {
        const imovel = imoveis[i];
        
        // Re-scrape se faltar imagem, se a data for N/A ou se a data for um cronômetro relativo (ex: '01d 22h')
        const isRelativeTimer = imovel.dataFinal.includes('d ') || imovel.dataFinal.includes('h ') || imovel.dataFinal.includes('\n') || imovel.dataFinal.includes('DIAS');
        const needsScrape = imovel.isNew || imovel.dataFinal === 'N/A' || imovel.imagemUrl === '' || imovel.numeroMatricula === 'N/A' || isRelativeTimer;
        
        if (!needsScrape) { console.log(`[${i + 1}/${imoveis.length}] Pulando ID: ${imovel.id}`); continue; }
        console.log(`[${i + 1}/${imoveis.length}] Scraping ID: ${imovel.id} ${imovel.isNew ? '(NOVO!)' : '(ATUALIZANDO)'}`);
        
        const page = await browser.newPage();
        await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36');
        try {
            await page.goto(imovel.link, { waitUntil: 'networkidle2', timeout: 60000 });
            await page.waitForSelector('.cronometro, .dados-imovel', { timeout: 10000 }).catch(() => {});
            await new Promise(r => setTimeout(r, 8000));
            const pageText = await page.evaluate(() => document.body.innerText);
            const fullHTML = await page.content();
            const searchIn = pageText + ' ' + fullHTML;

            const editalUrl = await page.evaluate(() => {
                const anchors = Array.from(document.querySelectorAll('a'));
                const edital = anchors.find(a => a.innerText.toLowerCase().includes('edital') || (a.href && a.href.toLowerCase().includes('edital')));
                return edital ? edital.href : 'N/A';
            });
            imovel.edital = editalUrl;

            // Prioridade total para data absoluta (DD/MM/YYYY HH:MM:SS)
            const absoluteRegexes = [
                /(\d{2}\/\d{2}\/\d{4}\s*\d{2}:\d{2}:\d{2})/,
                /Fim da [Dd]isputa:\s*(\d{2}\/\d{2}\/\d{4}\s*\d{2}:\d{2}:\d{2})/i,
                /Encerramento:\s*(\d{2}\/\d{2}\/\d{4}\s*\d{2}:\d{2}:\d{2})/i,
                /Data final do leilão:\s*(\d{2}\/\d{2}\/\d{4}\s*\d{2}:\d{2}:\d{2})/i,
                /(\d{2}\/\d{2}\/\d{4}\s*\d{2}:\d{2})/,
                /Data final:\s*(\d{2}\/\d{2}\/\d{4})/i
            ];
            let foundDate = false;
            for (const reg of absoluteRegexes) {
                const match = searchIn.match(reg);
                if (match) { imovel.dataFinal = (match[1] || match[0]).trim(); foundDate = true; break; }
            }
            // Se não achar absoluta, tenta capturar o cronômetro como última opção
            if (!foundDate) {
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
                const combined = Array.from(document.querySelectorAll('.dados-imovel, #informacoes')).map(el => el.innerText).join(' ');
                const keywords = ['IPTU', 'dívida', 'débito', 'condomínio'];
                const sents = combined.split('\n').filter(s => keywords.some(k => s.toLowerCase().includes(k.toLowerCase())));
                return sents.map(s => s.trim()).join(' | ').slice(0, 800);
            });

            const averbMatch = searchIn.match(/Averbação dos leilões negativos:\s*([^|.\n]+)/i);
            if (averbMatch) imovel.averbacaoLeiloes = averbMatch[1].trim();

            const imgUrl = await page.evaluate(() => {
                const selectors = ['#imgImovel', '.carousel-inner .active img', '.carousel-inner img', '#nav-img-0', '.dados-imovel img'];
                for (const sel of selectors) {
                    const el = document.querySelector(sel);
                    if (el && el.src && el.src.startsWith('http') && !el.src.includes('seta-')) return el.src;
                }
                const photo = Array.from(document.querySelectorAll('img')).find(i => (i.src.includes('foto') || i.src.includes('img')) && i.src.includes('venda-imoveis'));
                return photo ? photo.src : '';
            });
            if (imgUrl) imovel.imagemUrl = imgUrl;

            const mMatch = searchIn.match(/Matrícula\(s\):\s*(\d+)/i) || searchIn.match(/Matrícula:\s*(\d+)/i);
            if (mMatch) imovel.numeroMatricula = mMatch[1];
            const iMatch = searchIn.match(/Inscrição imobiliária:\s*([\d.]+)/i) || searchIn.match(/Inscrição:\s*([\d.]+)/i);
            if (iMatch) imovel.inscricaoImobiliaria = iMatch[1];

            if (imovel.matriculaUrl && imovel.matriculaUrl !== 'N/A' && (!imovel.proprietarios || imovel.proprietarios.length === 0)) {
                imovel.proprietarios = await extractOwnerInfoFromPDF(imovel.matriculaUrl);
            }
        } catch (error) { console.error(`Error ${imovel.id}: ${error.message}`); }
        finally { await page.close(); }
    }
    await browser.close();
}

async function main() {
    try {
        const imoveis = await downloadAndFilterCSV();
        if (imoveis.length > 0) await scrapeDetails(imoveis);
        fs.writeFileSync(DB_FILE, JSON.stringify(imoveis, null, 2));
        fs.writeFileSync(OUTPUT_FILE, JSON.stringify(imoveis, null, 2));
        console.log(`Done! Database and Results updated.`);
    } catch (error) { console.error('Execution failed:', error); }
}
main();
