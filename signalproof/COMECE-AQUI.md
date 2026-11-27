# SignalProof: plano de 2 dias

## A ideia em uma frase
Agentes de IA que só conseguem operar depois de registrar na Solana tudo o que leram (via Firecrawl). O registro e a operação acontecem na mesma instrução, o resultado é medido pelo Pyth, e qualquer pessoa confere no navegador.

## Dia 1: fazer funcionar de ponta a ponta

**Manhã: o programa e as carteiras**
1. `npm install`, preencher o `apps/worker/.env`.
2. Build: sigam a sequência do passo 1 do README (`cargo build-sbf --tools-version v1.57`, `anchor keys sync`, de novo o `cargo build-sbf`, depois `anchor idl build`). O `anchor build` puro falha nesta versão, e a seção "Building" do README explica o motivo. Não apaguem o `Cargo.lock`.
3. `anchor deploy` na devnet e `cargo test -p signalproof`.
4. Criar as carteiras (operador + 2 agentes), fazer airdrop e rodar `npm run check-feeds` para preencher os `feedId` no `config/agents.json`. Ativo sem feed no Pyth sai da lista.

**Tarde: os agentes**
5. `npm run create-vaults`.
6. `AGENT=news npm run agents`. Confiram nos logs as chamadas do Firecrawl e a transação.
7. `AGENT=tvl npm run agents`. O log `[tvl] ... data_path=` mostra se os dados vieram do Alexandria ou da página do DeFiLlama. Para a track da Firecrawl, o ideal é `alexandria`. Se cair na página e ela não mostrar a variação de 7 dias, troquem a URL ou o ativo.
8. Deixem `npm run agents` rodando a cada 30 a 60 min e `npm run close` a cada 5 min **a partir da noite do dia 1**. Assim, no dia 2, já existe um histórico real.

## Dia 2: página, demo e pitch

**Manhã**
1. `npm run verify` (tudo precisa dar `[ok]`), depois `npm run export` e deploy da pasta `public/` (Vercel ou Netlify, arrastando a pasta).
2. Testar os botões "verify" e "verify totals" na página publicada.

**Tarde: demo de 3 minutos**
1. **O problema (20s):** agentes de IA e callers dizem que acertam, mas ninguém consegue auditar o que eles viram nem se esconderam operações.
2. **Ao vivo (60s):** rodar um agente. Mostrar o Firecrawl buscando (web + Alexandria), lendo as páginas e decidindo, e a transação que registra e opera ao mesmo tempo.
3. **O placar (40s):** abrir a página, abrir uma operação já fechada e mostrar as fontes e a página inteira que o agente leu.
4. **A prova (30s):** clicar em "verify" e explicar que o hash foi calculado no navegador e lido direto da blockchain.
5. **Os limites, com honestidade (20s):** é uma trilha de auditoria, não prova de raciocínio; vale para tudo o que este cofre fez; é paper trading.
6. **Próximos passos (10s):** swap real via Jupiter, evidências no Arweave e um SDK para qualquer agente.

## Se faltar tempo, cortem nesta ordem
1. O agente de TVL (fiquem só com o de notícias).
2. O modal de evidências (deixem só o "verify").
3. O deploy da página (rodem `npx serve public` localmente no demo).

**Não cortem:** o registro + execução atômicos, o fechamento pelo Pyth e o "verify". Eles são o produto.
