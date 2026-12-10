# BarberQueue

Micro SaaS para gestão de fila de atendimento por ordem de chegada (**FIFO**) com cálculo de espera **$M/D/k$** e vitrine personalizável de barbearia, construído com **HTML5, CSS3, Tailwind CSS e JavaScript (ES Modules)**.

## Estrutura do Projeto

- `index.html` — Estrutura semântica, fontes `Inter` e `Playfair Display`, CSS utilitário local e containers de abas/modais/toasts.
- `tailwind.config.js` — Configuração Tailwind CSS v3.4 (`brand` com variável CSS dinâmica e famílias tipográficas).
- `css/tailwind.css` — Camada utilitária compatível com Tailwind CSS compilada localmente para carregamento instantâneo offline e online.
- `css/styles.css` — Variáveis CSS de tema dinâmico (`--brand-accent`, `--brand-accent-rgb`), textura da capa, foco acessível e animações leves.
- `js/icons.js` — Ícones vetoriais Lucide em SVG inline locais (`renderLucideIcons`), sem dependência de CDN externo.
- `js/constants.js` — Paleta pré-definida de marca, categorias oficiais, ícone vetorial padrão e estado inicial (`shop`, `services`, `products`, `queue`, `stats`).
- `js/queueAlgorithm.js` — Algoritmo puro **$M/D/k$** para distribuição FIFO entre cadeiras/barbeiros ativos (`computeQueueSchedule`, `previewNewEntry`) e formatadores.
- `js/rbac.js` — Separação de papéis (`owner` vs `client`) e bloqueio estrito de ações administrativas na Página Pública do Cliente.
- `js/storage.js` — Camada isolada de leitura/escrita (`loadState`, `saveState`) com `try/catch` e normalização por entidade, preparada para migração futura para **Cloud Firestore + Firebase Auth**.
- `js/imageUtils.js` — Recorte centralizado 1:1 e redimensionamento via `<canvas>` (256×256 JPEG) no upload do ícone circular.
- `js/ui.js` — Renderização modular do cabeçalho, fila, cortes, personalização, produtos, modais customizados e notificações *toast*.
- `js/app.js` — Controlador principal, alternância Dono/Cliente, roteamento de abas, link compartilhável por slug e atualização periódica das estimativas a cada 15s.
- `tests/core.test.mjs` — Testes unitários automatizados do algoritmo $M/D/k$, RBAC, camada de persistência e cobertura local de CSS/ícones.

## Como Executar Localmente

Inicie um servidor HTTP estático na raiz do projeto (necessário para ES Modules):

```bash
python3 -m http.server 8765 --bind 127.0.0.1
```

Acesse `http://127.0.0.1:8765` no navegador. Para abrir diretamente na Página Pública do Cliente, use `?modo=cliente`.

## Como Rodar os Testes

```bash
node --test tests/core.test.mjs
```

## Migração Futura para Nuvem (Firebase / Firestore)

Toda leitura e escrita do estado compartilhado da barbearia está isolada em [`js/storage.js`](js/storage.js) (`loadState` / `saveState`) sobre o modelo explícito em 4 entidades (`shop`, `services`, `products`, `queue`) + `stats`. Para conectar ao **Cloud Firestore** e **Firebase Auth**:

1. Autentique o dono com Firebase Auth e vincule o papel em `js/rbac.js` às *Custom Claims* / Security Rules do Firestore.
2. Substitua `loadState` e `saveState` em `js/storage.js` por leituras/escritas nas coleções/documentos do Firestore (`shops/{slug}` + subcoleções `services`, `products`, `queue`), mantendo o mesmo contrato de dados retornado para `app.js` e `ui.js`.