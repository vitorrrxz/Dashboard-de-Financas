import crypto from 'crypto';

/**
 * Contagem do express-rate-limit na tabela `RateLimit`, a mesma do Better Auth: na Vercel cada instância da
 * função teria a sua contagem em memória (FIN-120), e aqui o limite é o que segura o custo da API.
 *
 * `prefix` separa estas chaves das do Better Auth. Ele apaga da tabela as linhas mais velhas que a maior
 * janela dele (15 min), então a janela usada com esta classe não pode passar disso.
 */
export class DatabaseRateLimitStore {
  constructor({ prisma, prefix }) {
    this.prisma = prisma;
    this.prefix = prefix;
  }

  init({ windowMs }) {
    this.windowMs = windowMs;
  }

  async increment(key) {
    const row = { key: `${this.prefix}:${key}` };
    const now = Date.now();
    // Soma no próprio banco, para dois pedidos ao mesmo tempo contarem dois. `lastRequest` é o começo da janela.
    const { count } = await this.prisma.rateLimit.updateMany({
      where: { ...row, lastRequest: { gt: now - this.windowMs } },
      data: { count: { increment: 1 } },
    });
    if (count === 0) {
      await this.prisma.rateLimit.upsert({
        where: row,
        create: { ...row, id: crypto.randomUUID(), count: 1, lastRequest: now },
        update: { count: 1, lastRequest: now },
      });
    }
    const current = await this.prisma.rateLimit.findUnique({ where: row });
    return {
      totalHits: current?.count ?? 1,
      resetTime: new Date(Number(current?.lastRequest ?? now) + this.windowMs),
    };
  }

  async decrement(key) {
    await this.prisma.rateLimit.updateMany({
      where: { key: `${this.prefix}:${key}`, count: { gt: 0 } },
      data: { count: { decrement: 1 } },
    });
  }

  async resetKey(key) {
    await this.prisma.rateLimit.deleteMany({ where: { key: `${this.prefix}:${key}` } });
  }
}
