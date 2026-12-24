// Utilitário compartilhado pelos testes de integração do backend (FIN-031 em
// docs/BACKLOG_DETAIL.md). Cada arquivo de teste chama `createTestApp(nomeUnico)` UMA VEZ
// em `beforeAll`, o que: (1) aponta `DATABASE_URL` para um arquivo SQLite isolado,
// nunca `dev.db`; (2) aplica o schema atual, copiando o banco-modelo já pronto (ver FIN-114
// e `global-setup.js`, que cria esse modelo uma vez com `prisma db push`, no início da
// suíte inteira); (3) importa `server.js` dinamicamente — import dinâmico, não `import`
// estático no topo do arquivo, porque os módulos ESM avaliam `import`s antes de qualquer
// código do teste rodar, e `server.js` lê `DATABASE_URL`/`BETTER_AUTH_SECRET` do ambiente no
// momento em que é carregado. O Vitest isola o registro de módulos por arquivo de teste
// (por padrão), então cada arquivo de teste que chama isto recebe sua própria instância de
// `server.js`/Prisma, sem vazar estado entre suítes.
import { copyFileSync, existsSync, unlinkSync } from 'fs';
import { createServer } from 'http';

// FIN-121 — segredo do Better Auth (assina os cookies de sessão e cifra os segredos do 2FA).
export const TEST_AUTH_SECRET = 'test_auth_secret_' + 'x'.repeat(40); // >= 32 chars, exigido pelo servidor
// FIN-114 — banco com o schema já aplicado (sem nenhuma linha), criado uma vez por
// `global-setup.js` antes de qualquer arquivo de teste rodar. Caminho fixo: é o único jeito de
// `global-setup.js` (roda isolado, fora do grafo de módulos dos testes) e este arquivo
// concordarem em onde ele está, sem um terceiro lugar para configurar o mesmo valor duas vezes.
export const TEST_TEMPLATE_DB = './test_template.db';

export async function createTestApp(dbName, { authRateLimit, frontendDir, socialProviders = {}, twoFactorRequired = false } = {}) {
  const dbFile = `./test_${dbName}.db`;
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    if (existsSync(dbFile + suffix)) unlinkSync(dbFile + suffix);
  }

  process.env.DATABASE_URL = `file:${dbFile}`;
  process.env.BETTER_AUTH_SECRET = TEST_AUTH_SECRET;
  process.env.PLUGGY_CLIENT_ID = '';
  process.env.PLUGGY_CLIENT_SECRET = '';
  // Assistente: sem chave, mesmo que o .env de quem roda os testes tenha uma — nenhum teste pode chamar (nem
  // pagar) a API de verdade. O teste do assistente define uma fictícia, apontada para um servidor local.
  process.env.ANTHROPIC_API_KEY = '';
  process.env.FRONTEND_URL = 'http://localhost:5173';
  // Testes de auth/isolamento fazem dezenas de register/login em sequência contra o mesmo
  // app — sem um limite alto aqui, o rate limit de produção (10/15min, ver FIN-007)
  // derrubaria a própria suíte de testes com 429. `authRateLimit` permite o inverso: um
  // teste dedicado a validar o rate limit em si passa um valor baixo proposital.
  process.env.AUTH_RATE_LIMIT = String(authRateLimit ?? 1000);
  // FIN-108: pasta do build do frontend servida pela API. Sem `frontendDir`, vazia — mesmo que o .env de
  // quem roda os testes defina FRONTEND_DIR, porque o dotenv não sobrescreve variável que já existe.
  process.env.FRONTEND_DIR = frontendDir ?? '';
  // FIN-123: a verificação em duas etapas obrigatória fica de fora, a não ser no teste dela — senão
  // cada teste teria de ativá-la antes de usar qualquer rota.
  process.env.TWO_FACTOR_REQUIRED = twoFactorRequired ? 'true' : 'false';
  // FIN-122: login social desligado, a não ser que o teste passe credenciais (ex.: { google: true }).
  for (const provider of ['GOOGLE', 'GITHUB', 'MICROSOFT']) {
    const on = socialProviders[provider.toLowerCase()];
    process.env[`${provider}_CLIENT_ID`] = on ? `test-${provider.toLowerCase()}-client` : '';
    process.env[`${provider}_CLIENT_SECRET`] = on ? `test-${provider.toLowerCase()}-secret` : '';
  }

  // FIN-114 — copiar o banco-modelo (`-wal`/`-shm` inclusive, se sobrou algum do `db push` que o
  // criou) é ordens de magnitude mais rápido que rodar `npx prisma db push` de novo por arquivo de
  // teste: uma cópia de arquivo, em vez de subir o CLI e o schema engine do Prisma a cada suíte.
  for (const suffix of ['', '-wal', '-shm']) {
    if (existsSync(TEST_TEMPLATE_DB + suffix)) copyFileSync(TEST_TEMPLATE_DB + suffix, dbFile + suffix);
  }

  // Import estático (não dinâmico com variável) — o Vite não consegue analisar
  // estaticamente `import(`../server.js?x=${var}`)` para seu grafo de módulos. O Vitest já
  // isola o registro de módulos por arquivo de teste por padrão, então um único
  // `import()` deste caminho fixo por arquivo é suficiente para não vazar estado entre
  // suítes de teste.
  const { app, prisma } = await import('../server.js');

  // Um servidor só, já em 127.0.0.1. Com a função `app`, o supertest abre um por requisição no endereço genérico e
  // conecta em 127.0.0.1: no macOS, um programa qualquer que use a mesma porta só em 127.0.0.1 respondia no lugar do
  // app, e um teste ao acaso falhava com 404.
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

  return {
    app: server,
    cleanup: async () => {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      // Precisa desconectar antes de apagar o arquivo — o driver better-sqlite3 mantém o
      // arquivo aberto, e no Windows isso faz o `unlink` falhar com `EBUSY`.
      await prisma.$disconnect();
      for (const suffix of ['', '-journal', '-wal', '-shm']) {
        if (existsSync(dbFile + suffix)) unlinkSync(dbFile + suffix);
      }
    },
  };
}
