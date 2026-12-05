# 🏢 Pesquisador de Imóveis Caixa - Londrina

Este projeto é uma ferramenta de automação para busca, filtragem e análise de imóveis de leilão/venda da Caixa Econômica Federal localizados em Londrina - PR.

## 🚀 Funcionalidades

- **Busca Automática:** Baixa o CSV oficial da Caixa e filtra por Londrina e pelas modalidades Venda Online, Venda Direta Online, Compra Direta, Licitação Aberta e Leilão SFI, sem limite de valor. Os filtros de valor, tipo e modalidade ficam na página (Leilão SFI vem desmarcado).
- **Busca no site da Caixa:** O CSV pode ficar dias sem atualizar, então o scraper também consulta a busca do site (Londrina, todas as modalidades). Imóveis que aparecem lá e ainda não estão no CSV entram como novos, com os dados lidos da página de detalhe.
- **FGTS:** Salva as formas de pagamento de cada imóvel (`formasPagamento`, `aceitaFGTS`) e permite filtrar só os que aceitam FGTS.
- **Extração de Dados Técnicos:** Captura número de processo, matrícula, inscrição imobiliária e status de averbação.
- **OCR Integrado:** Lê automaticamente os PDFs das matrículas (mesmo os digitalizados) para extrair nomes e CPFs/CNPJs dos proprietários e devedores.
- **Interface Visual:** Painel moderno em HTML/CSS para visualização dos imóveis em cards, com fotos e links diretos.
- **Aba Mudanças:** Cada execução do `index.js` compara o banco antigo com o novo e grava `mudancas.json` (imóveis novos, que ficaram indisponíveis, que voltaram e que mudaram de preço, desconto, modalidade, datas ou FGTS). A página mostra isso na aba "Mudanças".
- **Histórico Persistente:** Salva os imóveis em um banco de dados local (`database.json`) para rastrear quando cada oportunidade foi descoberta.
- **Geolocalização:** Links diretos para o Google Maps otimizados para casas e apartamentos.

## 🛠️ Tecnologias Utilizadas

- **Node.js:** Ambiente de execução.
- **Puppeteer:** Navegação automatizada para scraping do site da Caixa.
- **Tesseract OCR & Poppler:** Extração de texto de documentos digitalizados (scans).
- **Tailwind CSS:** Estilização da interface visual.
- **pdf-parse & pdf-to-img:** Manipulação e conversão de documentos PDF.

## 📋 Pré-requisitos

Antes de começar, você precisará ter instalado:
1.  [Node.js](https://nodejs.org/) (v18 ou superior)
2.  [Tesseract OCR](https://tesseract-ocr.github.io/tessdoc/Installation.html) (`brew install tesseract`)
3.  [Poppler](https://poppler.freedesktop.org/) (`brew install poppler`)

## 🔧 Instalação

1.  Clone ou baixe este diretório.
2.  No terminal, instale as dependências:
    ```bash
    npm install
    ```

## 📖 Como Usar

### 1. Atualizar Dados
Para buscar novos imóveis no site da Caixa e processar as matrículas:
```bash
node index.js
```

Para uma atualização mais rápida, pulando a leitura dos PDFs (OCR):
```bash
node index.js --skip-ocr
```
Por padrão o robô abre 3 abas do Chrome em paralelo. Para mudar a quantidade (menos abas = menos chance de cair no anti-bot da Caixa):
```bash
node index.js --concurrency=1
```
A janela do Chrome fica minimizada durante a execução e só aparece se o anti-bot da Caixa pedir uma verificação (resolva o desafio e ela volta a minimizar). Para manter a janela sempre visível:
```bash
node index.js --show-browser
```
*As páginas dos imóveis levam menos de 1 segundo cada; o que mais demora é a leitura dos PDFs (OCR).*

### 2. Visualizar no Navegador
Para abrir a interface visual, primeiro inicie o servidor local:
```bash
node server.js
```
Depois, acesse: **[http://localhost:8080](http://localhost:8080)**

## 📂 Estrutura de Arquivos

- `index.js`: Script principal de busca e extração (Scraper + OCR).
- `server.js`: Servidor local simples para servir o painel.
- `index.html`: Interface visual do projeto.
- `database.json`: Banco de dados local e histórico de todos os imóveis encontrados.

## ⚠️ Observações Técnicas
- A extração de lances e proprietários depende da estabilidade do portal da Caixa e da qualidade do PDF da matrícula.
- Imóveis de "Venda Online" e "Venda Direta Online" ficam sem data final (`N/A`).
