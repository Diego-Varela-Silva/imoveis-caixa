# Instruções Críticas para IA (Mandatos Foundacionais)

Este arquivo contém regras fundamentais que devem ser seguidas por qualquer agente de IA operando neste repositório. Estes mandatos têm precedência sobre fluxos de trabalho padrão.

## 🛑 Arquivos de Manutenção Obrigatória

Os seguintes arquivos **NÃO** devem ser ignorados, deletados ou adicionados ao `.gitignore`. Eles são essenciais para o funcionamento e a consistência do projeto:

1.  **`database.json`**: Funciona como o banco de dados local e histórico permanente de imóveis. Deve ser mantido no repositório para preservar o histórico de descobertas entre diferentes máquinas/sessões.
2.  **`package-lock.json`**: Garante o determinismo das dependências do Node.js. Deve ser mantido e commitado sempre que houver mudanças em pacotes.

## 🛠️ Diretrizes de Edição

- Ao atualizar o script de busca (`index.js`), garanta que a lógica de persistência no `database.json` seja sempre preservada.
- Nunca reverta mudanças que envolvam a consolidação de dados nestes arquivos sem instrução expressa do usuário.
