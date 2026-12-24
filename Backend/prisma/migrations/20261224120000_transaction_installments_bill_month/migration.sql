-- Parcela da compra no cartão (n de N), o mês de vencimento da fatura dela e a versão da classificação de cada conexão da Pluggy. ADD COLUMN em vez
-- de recriar as tabelas, como em 20261022210000_extra_incomes. Nenhuma linha muda aqui: as transações já
-- importadas são corrigidas na próxima sincronização.
ALTER TABLE "Transaction" ADD COLUMN "installmentNumber" INTEGER;
ALTER TABLE "Transaction" ADD COLUMN "totalInstallments" INTEGER;
ALTER TABLE "Transaction" ADD COLUMN "billMonth" TEXT;
ALTER TABLE "PluggyItem" ADD COLUMN "syncVersion" INTEGER NOT NULL DEFAULT 0;
