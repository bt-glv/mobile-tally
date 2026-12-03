# Serviços do Firebase (`ClienteService` e `VendedorService`)

Este documento explica, de forma prática, como funcionam os serviços responsáveis por conversar com o Cloud Firestore no app, respeitando todas as restrições de [`firebase.rules`](../firebase.rules).

---

## 1. Arquitetura Geral

| Arquivo | Papel |
| --- | --- |
| [`src/app/services/firebase.ts`](../src/app/services/firebase.ts) | Inicializa Firebase App, Auth e Firestore e expõe o `syncDocument` para escuta em tempo real. |
| [`src/app/services/cliente.service.ts`](../src/app/services/cliente.service.ts) | Operações de leitura, escuta em tempo real e atualização de perfil do **Cliente**. |
| [`src/app/services/vendedor.service.ts`](../src/app/services/vendedor.service.ts) | Operações da **Loja** (leitura/escuta de cartões, edição da loja e fluxo completo de QR Code). |
| [`src/app/aux/qr/qr-conteudo.ts`](../src/app/aux/qr/qr-conteudo.ts) | Montagem e leitura dos QR Codes (`tally:cliente:...` e `tally:cupom:...`). |
| [`firebase.rules`](../firebase.rules) | Regras de segurança que validam permissões, tipos e unicidade de cartão ativo. |
| [`firestore.indexes.json`](../firestore.indexes.json) | Índices compostos para ordenar cartões por `updatedAt` descendente. |

---

## 2. Sincronização em Tempo Real (`Firebase.syncDocument`)

O método `syncDocument` em [`firebase.ts`](../src/app/services/firebase.ts) aceita tanto um **documento único** (`DocumentReference<T>`) quanto uma **consulta/coleção** (`Query<T>`), devolvendo um *signal* reativo do Angular:

- **Documento único (`DocumentSync<T>`):**
  - `data`: `WritableSignal<T | null>` — atualiza automaticamente sempre que o documento muda no Firestore (ou `null` se não existir).
  - `docRef`: referência do documento observado.
  - `unsubscribe()`: fecha a conexão `onSnapshot`.
- **Lista / Consulta (`QuerySync<T>`):**
  - `data`: `WritableSignal<T[]>` — atualiza automaticamente com os documentos retornados pela consulta.
  - `queryRef`: consulta observada.
  - `unsubscribe()`: fecha a conexão `onSnapshot`.

> **Importante:** Sempre chame `sync.unsubscribe()` ao sair da tela (ex.: em `ionViewDidLeave` ou `ngOnDestroy`) para evitar conexões abertas e leituras desnecessárias no Firestore.

---

## 3. `ClienteService`

Gerencia as operações de um cliente autenticado, sempre filtrando pelo `uid` do usuário logado para cumprir as regras de segurança (`clients/{uid}` e `cards` com `where('clientId', '==', uid)`).

### Métodos disponíveis

| Método | Retorno | O que faz |
| --- | --- | --- |
| `observeCards(clientId?)` | `QuerySync<Card>` | Observa em tempo real **todos** os cartões do cliente (ativos e resgatados), ordenados por `updatedAt` descendente via `syncDocument`. |
| `getCards(clientId?)` | `Promise<Card[]>` | Busca única de todos os cartões do cliente (ativos e resgatados), ordenados do mais recente para o mais antigo. |
| `getCardById(cardId, clientId?)` | `Promise<Card \| null>` | Busca um cartão específico do cliente usando filtro `clientId == uid` (retorna `null` se não existir ou pertencer a outro usuário, sem gerar erro de permissão). |
| `observeCardById(cardId)` | `DocumentSync<Card>` | Observa em tempo real um único documento `cards/{cardId}` via `syncDocument`. |
| `getClientInfo()` | `Promise<Client \| null>` | Aguarda `authStateReady()` e busca `clients/{uid}`. Retorna `null` se deslogado ou se o documento não existir. |
| `observeClientInfo(clientId?)` | `DocumentSync<Client>` | Observa em tempo real o perfil do cliente em `clients/{uid}` via `syncDocument`. |
| `updateClientName(name)` | `Promise<Client>` | Atualiza apenas o nome do cliente (1 a 100 caracteres), mantendo `email` e `createdAt` intactos conforme exigido por `firebase.rules`. |

### Exemplo de uso (Cliente)

```ts
export class ClienteExemploPage {
    private readonly clienteService = inject(ClienteService);
    private cardsSync?: QuerySync<Card>;

    readonly cartoes = computed(() => this.cardsSync?.data() ?? []);

    ionViewDidEnter(): void {
        this.cardsSync = this.clienteService.observeCards();
    }

    ionViewDidLeave(): void {
        this.cardsSync?.unsubscribe();
    }

    async carregarPerfil(): Promise<void> {
        const perfil = await this.clienteService.getClientInfo();
        if (perfil) {
            // Ex.: gerar QR incluindo o nome do cliente para o primeiro cartão
            const qr = montarQrCliente(perfil.id, Date.now(), perfil.nome);
        }
    }
}
```

---

## 4. `VendedorService`

Gerencia as operações da loja autenticada, respeitando a trava `activeCards/{storeId}_{clientId}` (que garante **no máximo 1 cartão não resgatado por cliente em cada loja**) e as transições permitidas por [`firebase.rules`](../firebase.rules).

### Métodos disponíveis

| Método | Retorno | O que faz |
| --- | --- | --- |
| `observeCards(storeId?)` | `QuerySync<Card>` | Observa em tempo real todos os cartões da loja (`storeId == uid`), ordenados por `updatedAt` descendente via `syncDocument`. |
| `getCards(storeId?)` | `Promise<Card[]>` | Busca única de todos os cartões da loja, do mais recente para o mais antigo. |
| `getCardById(cardId, storeId?)` | `Promise<Card \| null>` | Busca um cartão específico pertencente à loja (`null` se não existir ou for de outra loja). |
| `observeCardById(cardId)` | `DocumentSync<Card>` | Observa em tempo real um único documento `cards/{cardId}` via `syncDocument`. |
| `getStoreInfo()` | `Promise<Store \| null>` | Aguarda `authStateReady()` e busca `stores/{uid}`. |
| `observeStoreInfo(storeId?)` | `DocumentSync<Store>` | Observa em tempo real o documento `stores/{uid}` via `syncDocument`. |
| `updateStore(updates, syncActiveCards = true)` | `Promise<Store>` | Atualiza `name`, `pointsRequired` (1..100) e/ou `rewardDescription` (0..300) preservando `createdAt`. Se `syncActiveCards` for `true` e o nome/prêmio mudar, propaga para cartões não resgatados (`status !== 'claimed'`) em lotes (`writeBatch`). |
| `inspectQrCode(qrContent, clientName?)` | `Promise<QrInspectResult>` | **Somente leitura:** interpreta e valida o QR Code sem gravar nada no Firestore — ideal para exibir o diálogo de confirmação antes de pontuar ou resgatar. |
| `processQrCode(qrContent, clientName?)` | `Promise<QrScanResult>` | **Passo único:** valida o QR Code e executa direto a operação no Firestore (dar ponto, criar cartão ou resgatar cupom). |
| `addPointToClient(clientId, clientName?)` | `Promise<QrScanResult>` | Confirma `+1` ponto para o cliente (ou cria o primeiro cartão com 1 ponto + trava em `activeCards`). |
| `claimCardById(cardId)` | `Promise<QrScanResult>` | Confirma o resgate de um cartão `'complete'`, marcando-o como `'claimed'` e apagando a trava em `activeCards` no mesmo `writeBatch`. |

---

### Formatos de QR Code ([`qr-conteudo.ts`](../src/app/aux/qr/qr-conteudo.ts))

1. **QR do Cliente:**
   `tally:cliente:<clientId>:<expiraEm>[:<nomeCodificado>]`
   - Válido por **3 minutos** (`VALIDADE_QR_CLIENTE`).
   - O último segmento (`nomeCodificado`, via `encodeURIComponent`) é opcional e permite preencher `Card.clientName` já no primeiro cartão sem que a loja precise ler `clients/{clientId}` (que é restrito ao próprio cliente por conter e-mail).
2. **QR do Cupom (Cartão Completo):**
   `tally:cupom:<cardId>`
3. **Código digitado manualmente (fallback):**
   Se o texto não começar com `tally:`, o serviço verifica primeiro se o ID corresponde a um cartão da loja; se não corresponder, trata como `clientId`.

---

### Fluxo de QR Code: Passo Único vs. Dois Passos (com Confirmação)

- **Passo único (`processQrCode`):** útil quando não há diálogo de confirmação intermediário.
- **Dois passos (`inspectQrCode` → confirmação do vendedor → `addPointToClient` ou `claimCardById`):** ideal para telas como `PontosPage`, onde o vendedor confirma na tela antes de gravar no banco.

```ts
// Exemplo em 2 passos (com confirmação):
const preview = await this.vendedorService.inspectQrCode(qrLido);
if (!preview.ok) {
    return this.mostrarAlerta('Aviso', preview.message);
}

const confirmou = await this.confirmar(preview.message);
if (!confirmou) {
    return;
}

const resultado =
    preview.intent === 'claim_card'
        ? await this.vendedorService.claimCardById(preview.card!.id)
        : await this.vendedorService.addPointToClient(preview.clientId!, preview.clientName);
```

### Códigos de Retorno (`QrInspectIntent` e `QrScanAction`)

- **`QrInspectIntent` (retornado por `inspectQrCode`):**
  - `'add_point'` — cliente já tem cartão `'incomplete'` ativo; pronto para ganhar `+1` ponto.
  - `'create_card'` — cliente ainda não tem cartão ativo nesta loja; pronto para criar cartão com 1 ponto.
  - `'claim_card'` — cupom pertence a um cartão `'complete'`; pronto para ser resgatado.
  - `'rejected'` — código inválido, expirado, loja não autenticada ou estado incompatível (`action` traz o motivo exato).

- **`QrScanAction` (retornado por `processQrCode`, `addPointToClient`, `claimCardById` e em `inspectQrCode.action`):**
  - **Sucesso (`ok: true`):** `'point_added'`, `'card_created'`, `'card_claimed'`
  - **Rejeição (`ok: false`):** `'card_already_complete'`, `'card_incomplete'`, `'card_already_claimed'`, `'card_not_found'`, `'client_not_found'`, `'expired_qr'`, `'invalid_qr'`, `'unauthenticated'`

---

## 5. Índices Compostos (`firestore.indexes.json`)

Por padrão, `observeCards` e `getCards` filtram apenas por igualdade (`where('clientId', ...)` ou `where('storeId', ...)`) e ordenam os resultados por `updatedAt` descendente no cliente. Isso permite que as listas funcionem imediatamente usando os índices simples nativos do Firestore, sem depender de implantação prévia de índices compostos.

Caso você opte no futuro por mover o `orderBy('updatedAt', 'desc')` para o servidor, o arquivo [`firestore.indexes.json`](../firestore.indexes.json) já deixa declarados os dois índices compostos necessários:

1. `cards`: `clientId` (`ASCENDING`) + `updatedAt` (`DESCENDING`)
2. `cards`: `storeId` (`ASCENDING`) + `updatedAt` (`DESCENDING`)

Para publicar esses índices no projeto Firebase:

```bash
npx -y firebase-tools@latest deploy --only firestore:indexes
```

> **Dica:** A criação de índices no Firestore pode levar alguns minutos até ficar com status *Enabled* no console. Enquanto o índice estiver sendo construído, consultas com `orderBy('updatedAt', 'desc')` no servidor retornarão erro de índice pendente.
