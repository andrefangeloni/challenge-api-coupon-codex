# challenge-api-coupon-codex

Fastify, TypeScript e SQLite nativo do Node.js. Requer Node.js 24 ou superior.

```sh
npm ci
npm test
npm run build
npm start
```

Por padrão, a API escuta em `http://127.0.0.1:3000` e cria o arquivo `cupons.sqlite` no diretório atual. Use `HOST`, `PORT` e `DATABASE_PATH` para alterar esses valores.

| Método e rota | Operação |
| --- | --- |
| `POST /coupons` | Cadastra um cupom e devolve `201`. |
| `GET /coupons/:code` | Consulta o cupom e seu contador `totalUses`. |
| `POST /redemptions` | Aplica os cupons de uma compra, registra os usos e devolve `201`. |

```sh
curl -X POST http://127.0.0.1:3000/coupons \
  -H 'Content-Type: application/json' \
  -d '{"code":"BEMVINDO","type":"percentage","value":10,"expiresAt":"2099-01-01T00:00:00Z","totalLimit":100,"perUserLimit":1}'

curl -X POST http://127.0.0.1:3000/redemptions \
  -H 'Content-Type: application/json' \
  -d '{"userId":"cliente-1","subtotalCents":3990,"codes":["BEMVINDO"]}'
```

O resgate retorna `id`, `userId`, `codes`, `subtotalCents`, `discountCents` e `totalCents`. Envie todos os códigos da compra no mesmo resgate. Os códigos são tratados sem distinção entre maiúsculas e minúsculas.

- Para `percentage`, `value` é um percentual inteiro de 1 a 100. Aplica-se no máximo um percentual sobre o subtotal, com arredondamento para baixo ao centavo. Os cupons `fixed` são aplicados em seguida, em centavos, até o total chegar a zero.
- A validade termina no instante `expiresAt`, em UTC. Cada cupom aplicado consome um uso. A API usa o `userId` enviado no corpo. Em uma integração com autenticação, use a identidade autenticada e o subtotal calculado pelo checkout.
- Erros de regra retornam `code` e `message`. Os status são `400` para entrada inválida, `404` para código inexistente, `409` para cadastro duplicado ou limite esgotado e `422` para cupom expirado ou combinação de percentuais. Se o SQLite continuar ocupado após o tempo de espera, a API retorna `503` com `Retry-After`.

O SQLite adquire o bloqueio de escrita com `BEGIN IMMEDIATE` antes de verificar os limites. O registro do resgate e os usos de todos os cupons são confirmados na mesma transação.
