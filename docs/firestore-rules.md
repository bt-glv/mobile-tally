# Regras de Segurança do Firestore (`firebase.rules`)

Este documento explica, de forma simples, como funcionam as regras de segurança do Cloud Firestore configuradas em [`firebase.rules`](../firebase.rules) (registrado em [`firebase.json`](../firebase.json)).

---

## 1. Ideia principal

As regras seguem dois princípios básicos:

1. **Negar tudo por padrão:** qualquer coleção ou operação que não esteja explicitamente liberada é bloqueada.
2. **Login obrigatório:** nenhum usuário deslogado pode ler ou escrever qualquer dado no banco.

---

## 2. Como o sistema diferencia Cliente e Loja

No Firestore, cada conta autenticada no Firebase Auth tem um identificador único (`uid`):

- **Cliente:** possui um documento em `clients/{uid}` (e **não** existe em `stores/{uid}`).
- **Loja:** possui um documento em `stores/{uid}` (e **não** existe em `clients/{uid}`).

Uma mesma conta **não pode** ser cliente e loja ao mesmo tempo — as regras bloqueiam o acesso cruzado.

---

## 3. Resumo das permissões

| Coleção | Quem pode ler / buscar | Quem pode criar | Quem pode atualizar | Quem pode deletar |
| --- | --- | --- | --- | --- |
| `clients/{clientId}` | Apenas o próprio cliente | Apenas o próprio cliente | Apenas o próprio cliente | Ninguém |
| `stores/{storeId}` | Apenas a própria loja | Apenas a própria loja | Apenas a própria loja | Ninguém |
| `cards/{cardId}` | Cliente (só os seus) e Loja (só os dela) | Apenas a loja dona do cartão* | Apenas a loja dona do cartão | Ninguém |
| `activeCards/{storeId}_{clientId}` | Cliente e Loja do par | Apenas a loja (em lote com o cartão) | Ninguém (imutável) | Apenas a loja (em lote ao resgatar) |
| Qualquer outro caminho | Ninguém | Ninguém | Ninguém | Ninguém |

*\*A criação de um cartão só é permitida se **não existir** outro cartão não resgatado (`activeCards/{storeId}_{clientId}`) para aquele cliente naquela loja.*

---

## 4. Regras por coleção

### `clients/{clientId}`
Guarda os dados do cliente (`name`, `email`, `createdAt`).

- **Leitura e busca:** somente o usuário cujo `uid` é igual ao `clientId` (e que não seja uma loja). Como o documento contém e-mail (dado pessoal), outras contas e lojas não podem lê-lo.
- **Criação e atualização:** apenas o próprio cliente.
- **Validações:**
  - Apenas os campos `name`, `email` e `createdAt` são aceitos (sem campos extras).
  - `name` entre 1 e 100 caracteres; `email` em formato válido (até 254 caracteres).
  - `createdAt` não pode ser alterado após a criação.

---

### `stores/{storeId}`
Guarda os dados da loja (`name`, `pointsRequired`, `rewardDescription`, `createdAt`).

- **Leitura e busca:** somente a loja cujo `uid` é igual ao `storeId` (e que não seja um cliente).
- **Criação e atualização:** apenas a própria loja.
- **Validações:**
  - Apenas `name`, `pointsRequired`, `rewardDescription` e `createdAt` são aceitos.
  - `name` entre 1 e 100 caracteres; `pointsRequired` inteiro entre 1 e 100; `rewardDescription` até 300 caracteres (pode começar vazio).
  - `createdAt` é imutável após a criação.

---

### `cards/{cardId}`
Guarda os cartões de fidelidade entre uma loja e um cliente (`storeId`, `clientId`, `storeName`, `rewardDescription`, `clientName`, `currentPoints`, `maxPoints`, `status`, `pointHistory`, `createdAt`, `updatedAt`, `claimedAt`).

- **Leitura e busca:**
  - **Clientes** só conseguem buscar cartões filtrando pelo próprio `clientId`.
  - **Lojas** só conseguem buscar cartões filtrando pelo próprio `storeId`.
  - Consultas sem esse filtro (ex.: tentar listar todos os cartões do banco) são bloqueadas automaticamente.
- **Criação (somente a loja):**
  - `storeId` precisa ser o `uid` da loja logada e `clientId` precisa existir em `clients`.
  - O cartão pode começar com `0` ou `1` ponto e nunca já como `claimed`.
  - Só é permitido criar se não existir uma trava em `activeCards/{storeId}_{clientId}` e se a trava for criada junto no mesmo lote (`writeBatch`).
- **Atualização (somente a loja dona do cartão):**
  Existem apenas **3 tipos de atualização permitidos** — clientes nunca podem alterar pontos ou status:
  1. **Dar ponto (`incomplete` → `incomplete` ou `complete`):** soma exatamente `+1` em `currentPoints`, adiciona 1 novo timestamp ao final de `pointHistory` sem alterar os anteriores e muda `status` para `complete` ao atingir `maxPoints`.
  2. **Resgatar prêmio (`complete` → `claimed`):** muda o status para `claimed`, preenche `claimedAt` e **remove** a trava em `activeCards/{storeId}_{clientId}` no mesmo lote (`writeBatch`). Depois de `claimed`, o cartão não pode mais ser alterado.
  3. **Sincronizar dados da loja (cartão não resgatado):** permite atualizar `storeName` ou `rewardDescription` (e `updatedAt`) sem mexer em pontos, histórico ou status.
- **Campos imutáveis:** `storeId`, `clientId`, `maxPoints` e `createdAt` nunca mudam depois de criados.

---

### `activeCards/{storeId}_{clientId}` (Trava de 1 cartão ativo)
O Firestore não permite fazer consultas (`where`) dentro das regras de segurança. Para garantir **no máximo 1 cartão não resgatado por cliente em cada loja**, existe a coleção auxiliar `activeCards`.

- O ID do documento é sempre `{storeId}_{clientId}` e guarda `{ cardId, storeId, clientId }`.
- **Ao criar um cartão:** o app cria o cartão em `cards/{cardId}` **e** cria `activeCards/{storeId}_{clientId}` juntos em um `writeBatch`. Se a trava já existir, o Firestore recusa a operação.
- **Ao resgatar um cartão:** o app marca o cartão como `claimed` **e** apaga `activeCards/{storeId}_{clientId}` juntos em um `writeBatch`, liberando o cliente para receber um novo cartão nessa loja no futuro.
- **Bônus:** ao ler o QR Code de um cliente, a loja pode consultar `activeCards/{storeId}_{clientId}` diretamente com um único `getDoc` para descobrir se já existe um cartão ativo (e qual é o `cardId` dele).

---

## 5. Como o app deve gravar (exemplos em TypeScript)

### Criar um novo cartão + trava
```ts
const batch = writeBatch(this.db);
const cardRef = doc(collection(this.db, 'cards')).withConverter(cardConverter);
const lockRef = doc(this.db, 'activeCards', `${storeId}_${clientId}`);

batch.set(cardRef, newCard);
batch.set(lockRef, { cardId: cardRef.id, storeId, clientId });

await batch.commit();
```

### Resgatar um cartão completo + liberar trava
```ts
card.claim();

const batch = writeBatch(this.db);
const cardRef = doc(this.db, 'cards', card.id).withConverter(cardConverter);
const lockRef = doc(this.db, 'activeCards', `${card.storeId}_${card.clientId}`);

batch.set(cardRef, card);
batch.delete(lockRef);

await batch.commit();
```

### Verificar se o cliente já tem cartão ativo na loja
```ts
const lockRef = doc(this.db, 'activeCards', `${storeId}_${clientId}`);
const lockSnap = await getDoc(lockRef);

if (lockSnap.exists()) {
    const activeCardId = lockSnap.data()['cardId'];
    // buscar e pontuar cards/{activeCardId}
}
```

---

## 6. Proteções extras incluídas

- **Esquema rígido:** nenhum documento aceita campos extras ou tipos errados.
- **Limites de tamanho:** strings e listas têm limites máximos para evitar abuso de armazenamento.
- **Timestamps confiáveis:** datas de criação, atualização e resgate aceitam uma margem de `±10 minutos` em relação ao relógio do servidor (`request.time`), tolerando pequenas diferenças no relógio do celular sem permitir falsificação de datas.
- **Sem deleção de histórico:** `clients`, `stores` e `cards` não podem ser deletados pelo app.

---

## 7. Como validar e publicar alterações nas regras

Antes de publicar, faça uma verificação de sintaxe (`dry-run`):

```bash
npx -y firebase-tools@latest deploy --only firestore:rules --dry-run
```

Para enviar as regras para o Firebase:

```bash
npx -y firebase-tools@latest deploy --only firestore:rules
```

> **Nota para produção:** hoje, no primeiro login de uma loja, o próprio app cria `stores/{uid}`. Como melhoria futura de segurança antes de escalar o app, recomenda-se atribuir uma *Custom Claim* (ex.: `role: 'store'`) via Admin SDK / Cloud Functions para impedir que uma conta recém-criada se registre como loja por conta própria.
