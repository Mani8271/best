/**
 * One-time balance reset after a payout that was settled outside the system.
 *
 * For every user:
 *  - Wallet.balance (Available Balance) = 0
 *  - Investment.roiBalance / commissionBalance = only earnings for payout dates AFTER the cutoff date
 *    (DAILY_ROI / DAILY_LEVEL_COMMISSION by meta.date), minus investment withdrawal requests made after
 *    the cutoff (deducted ROI -> Commission, same order as /withdraw/request; rejected ones refunded to ROI).
 *  - Spot balance and locked balance (pending withdrawals) are NOT touched.
 *
 * Each changed user gets an audit InvestmentTransaction of type BALANCE_RESET with the old values in meta.
 *
 * Usage:
 *   node scripts/resetBalancesAfterPayout.js                      # dry run, cutoff 2026-09-25
 *   node scripts/resetBalancesAfterPayout.js --date=2026-09-25    # dry run, custom cutoff
 *   node scripts/resetBalancesAfterPayout.js --apply              # writes changes
 *
 * Do NOT run POST /api/investment/admin/fix-balances after this: it rebuilds balances from the full
 * ledger and would undo this reset.
 */
const { sequelize } = require("../config/db.js");
const { Op } = require("sequelize");
const Wallet = require("../models/Wallet.js");
const Investment = require("../models/Investment.js");
const InvestmentTransaction = require("../models/InvestmentTransaction.js");

const APPLY = process.argv.includes("--apply");
const dateArg = process.argv.find((a) => a.startsWith("--date="));
const CUTOFF = dateArg ? dateArg.slice("--date=".length) : "2026-09-25";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const toIstDateStr = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const parseMeta = (m) => {
  if (typeof m === "string") {
    try { return JSON.parse(m); } catch { return {}; }
  }
  return m || {};
};

(async () => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(CUTOFF)) {
    console.error(`Invalid --date "${CUTOFF}", expected YYYY-MM-DD`);
    process.exit(1);
  }

  try {
    await sequelize.authenticate();
    console.log(`${APPLY ? "APPLY" : "DRY RUN"} — cutoff ${CUTOFF}: counting ROI/Commission for dates after ${CUTOFF}\n`);

    const userIds = new Set([
      ...(await Wallet.findAll({ attributes: ["userId"] })).map((w) => w.userId),
      ...(await Investment.findAll({ attributes: ["userId"] })).map((i) => i.userId),
    ]);

    let changed = 0;
    let totalWalletZeroed = 0;
    let totalRoiBefore = 0, totalRoiAfter = 0, totalCommBefore = 0, totalCommAfter = 0;

    for (const uId of userIds) {
      const t = await sequelize.transaction();
      try {
        const wallet = await Wallet.findOne({ where: { userId: uId }, transaction: t, lock: t.LOCK.UPDATE });
        const investment = await Investment.findOne({ where: { userId: uId }, transaction: t, lock: t.LOCK.UPDATE });

        const ledger = await InvestmentTransaction.findAll({
          where: { userId: uId, type: { [Op.in]: ["DAILY_ROI", "DAILY_LEVEL_COMMISSION", "WITHDRAWAL"] } },
          order: [["id", "ASC"]],
          transaction: t,
        });

        let roi = 0;
        let comm = 0;
        for (const txn of ledger) {
          const meta = parseMeta(txn.meta);
          const amt = Number(txn.amount || 0);

          if (txn.type === "DAILY_ROI" || txn.type === "DAILY_LEVEL_COMMISSION") {
            const payDate = meta.date || toIstDateStr(txn.createdAt);
            if (payDate <= CUTOFF) continue;
            if (txn.type === "DAILY_ROI") roi = round2(roi + amt);
            else comm = round2(comm + amt);
          } else {
            if (toIstDateStr(txn.createdAt) <= CUTOFF) continue;
            const desc = String(txn.description || "");
            const status = meta.status || (desc.includes("REJECTED") ? "REJECTED" : desc.includes("PAID/APPROVED") ? "APPROVED" : "PENDING");
            if (status === "PENDING") {
              let remaining = amt;
              const fromRoi = Math.min(roi, remaining);
              roi = round2(roi - fromRoi);
              remaining = round2(remaining - fromRoi);
              comm = round2(comm - Math.min(comm, remaining));
            } else if (status === "REJECTED") {
              roi = round2(roi + amt);
            }
          }
        }

        const oldWallet = round2(wallet ? wallet.balance : 0);
        const oldRoi = round2(investment ? investment.roiBalance : 0);
        const oldComm = round2(investment ? investment.commissionBalance : 0);
        const newRoi = investment ? roi : 0;
        const newComm = investment ? comm : 0;

        if (oldWallet === 0 && oldRoi === newRoi && oldComm === newComm) {
          await t.rollback();
          continue;
        }

        changed++;
        totalWalletZeroed = round2(totalWalletZeroed + oldWallet);
        totalRoiBefore = round2(totalRoiBefore + oldRoi);
        totalRoiAfter = round2(totalRoiAfter + newRoi);
        totalCommBefore = round2(totalCommBefore + oldComm);
        totalCommAfter = round2(totalCommAfter + newComm);
        console.log(`user=${uId} wallet ₹${oldWallet} -> ₹0 | ROI ₹${oldRoi} -> ₹${newRoi} | Comm ₹${oldComm} -> ₹${newComm}`);

        if (!APPLY) {
          await t.rollback();
          continue;
        }

        if (wallet) {
          wallet.balance = 0;
          wallet.totalBalance = round2(Number(wallet.spotBalance || 0) + Number(wallet.lockedBalance || 0));
          await wallet.save({ transaction: t });
        }
        if (investment) {
          investment.roiBalance = newRoi;
          investment.commissionBalance = newComm;
          await investment.save({ transaction: t });
        }

        await InvestmentTransaction.create(
          {
            userId: uId,
            type: "BALANCE_RESET",
            amount: 0,
            description: `Balance reset after ${CUTOFF} payout: Available ₹${oldWallet} -> ₹0, ROI ₹${oldRoi} -> ₹${newRoi}, Commission ₹${oldComm} -> ₹${newComm}`,
            meta: { cutoffDate: CUTOFF, oldWalletBalance: oldWallet, oldRoiBalance: oldRoi, oldCommissionBalance: oldComm, newRoiBalance: newRoi, newCommissionBalance: newComm },
          },
          { transaction: t }
        );

        await t.commit();
      } catch (err) {
        await t.rollback();
        console.error(`ERROR user=${uId}:`, err.message);
      }
    }

    console.log(`\n${APPLY ? "APPLIED" : "DRY RUN"}: ${changed} user(s)`);
    console.log(`  Available balance zeroed: ₹${totalWalletZeroed}`);
    console.log(`  ROI total:        ₹${totalRoiBefore} -> ₹${totalRoiAfter}`);
    console.log(`  Commission total: ₹${totalCommBefore} -> ₹${totalCommAfter}`);
    if (!APPLY && changed > 0) console.log("Re-run with --apply to write changes.");
    process.exit(0);
  } catch (err) {
    console.error("resetBalancesAfterPayout failed:", err);
    process.exit(1);
  }
})();
