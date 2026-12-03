/**
 * One-time repair for Level 1 Daily Commission transactions that were blindly
 * overwritten to ₹33.33 by an old server-startup migration.
 *
 * Amounts are recomputed from each transaction's own meta.investorActiveInvestment:
 *  - Already paid out (before user's last PAYOUT_TRANSFER): restored to the amount
 *    actually credited at that time (meta.ratePercentage), so history matches payouts.
 *  - Not yet paid out: recomputed with the current INVESTMENT_LEVEL_1_PERCENT setting.
 *
 * Usage:
 *   node scripts/fixLevel1Commissions.js          # dry run, prints changes only
 *   node scripts/fixLevel1Commissions.js --apply  # writes changes
 *
 * After --apply, call POST /api/investment/admin/fix-balances to resync balances.
 */
const { sequelize } = require("../config/db.js");
const InvestmentTransaction = require("../models/InvestmentTransaction.js");
const { getSettingNumber } = require("../config/settings.js");

const APPLY = process.argv.includes("--apply");
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

(async () => {
  try {
    await sequelize.authenticate();
    const level1Pct = await getSettingNumber("INVESTMENT_LEVEL_1_PERCENT", 2);

    const [lastTransfers] = await sequelize.query(
      `SELECT userId, MAX(id) AS lastId FROM InvestmentTransactions WHERE type = 'PAYOUT_TRANSFER' GROUP BY userId`
    );
    const lastTransferByUser = new Map(lastTransfers.map((r) => [Number(r.userId), Number(r.lastId)]));

    const txns = await InvestmentTransaction.findAll({
      where: { type: "DAILY_LEVEL_COMMISSION", level: 1 },
      order: [["id", "ASC"]],
    });

    let changed = 0;
    let skipped = 0;
    let totalDelta = 0;

    for (const txn of txns) {
      let meta = txn.meta || {};
      if (typeof meta === "string") {
        try { meta = JSON.parse(meta); } catch { meta = {}; }
      }

      const invested = Number(meta.investorActiveInvestment);
      if (!Number.isFinite(invested) || invested <= 0) {
        console.log(`SKIP #${txn.id}: no investorActiveInvestment in meta`);
        skipped++;
        continue;
      }

      const alreadyPaid = txn.id < (lastTransferByUser.get(Number(txn.userId)) || 0);
      const metaPct = Number(meta.ratePercentage);
      const pct = alreadyPaid && Number.isFinite(metaPct) && metaPct > 0 ? metaPct : level1Pct;
      const correct = round2(invested * (pct / 100 / 30));
      const current = round2(txn.amount);

      if (correct === current) continue;

      const delta = round2(correct - current);
      totalDelta = round2(totalDelta + delta);
      changed++;
      console.log(
        `#${txn.id} user=${txn.userId} date=${meta.date || "-"} invested=₹${invested} ${pct}% ${alreadyPaid ? "[paid]" : "[pending]"}: ₹${current} -> ₹${correct} (${delta >= 0 ? "+" : ""}${delta})`
      );

      if (APPLY) {
        txn.amount = correct;
        txn.description = String(txn.description || "").replace(/\(\d+(\.\d+)?% monthly\)/, `(${pct.toFixed(2)}% monthly)`);
        txn.meta = { ...meta, ratePercentage: pct, correctedFrom: current };
        await txn.save();
      }
    }

    console.log(`\n${APPLY ? "APPLIED" : "DRY RUN"}: ${changed} to fix, ${skipped} skipped, net delta ₹${totalDelta}`);
    if (!APPLY && changed > 0) console.log("Re-run with --apply to write changes.");
    if (APPLY && changed > 0) console.log("Now run POST /api/investment/admin/fix-balances to resync balances.");
    process.exit(0);
  } catch (err) {
    console.error("fixLevel1Commissions failed:", err);
    process.exit(1);
  }
})();
