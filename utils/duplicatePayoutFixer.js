const fs = require("fs");
const path = require("path");
const { Op } = require("sequelize");
const { sequelize } = require("../config/db.js");
const { UPLOAD_ROOT } = require("../config/upload.js");
const User = require("../models/User.js");
const Wallet = require("../models/Wallet.js");
const WalletTransaction = require("../models/WalletTransaction.js");
const InvestmentTransaction = require("../models/InvestmentTransaction.js");

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const toIstDateStr = (d) => new Date(d).toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
const parseMeta = (m) => {
  if (typeof m === "string") {
    try { return JSON.parse(m); } catch { return {}; }
  }
  return m || {};
};

// Next to UPLOAD_ROOT (survives redeploys) but outside it: UPLOAD_ROOT is served publicly at /uploads
const BACKUP_DIR = path.join(path.dirname(UPLOAD_ROOT), "payout_backups");

let isRunning = false;

/**
 * Removes duplicate bi-monthly payout transfers.
 *
 * Every server process ran the 00:00 cron at the same moment and each one credited the same ROI + Commission
 * to Available Balance (e.g. 3 x ₹3,750 on 10 Nov). payoutTransferEngine now locks the row and runs once per
 * user per day; this removes the extra credits that were already made.
 *
 * For every user, per payout date (PAYOUT_TRANSFER meta.date):
 *  - keeps the first PAYOUT_TRANSFER and deletes the extra ones (plus their matching wallet TOPUP rows)
 *  - deducts the extra amount from Wallet.balance (Available Balance)
 * Payouts before the user's latest BALANCE_RESET are skipped: that reset already zeroed Wallet.balance.
 * If the user already withdrew the extra money, the balance stops at ₹0 and the rest is reported as shortfall
 * (allowNegative keeps it as a negative balance that future payouts recover).
 * With apply, every deleted row and old balance is saved to BACKUP_DIR before anything is deleted.
 */
async function fixDuplicatePayoutTransfers({ apply = false, allowNegative = false, userID = null } = {}) {
  if (isRunning) {
    const err = new Error("Duplicate payout fix is already running");
    err.status = 409;
    throw err;
  }
  isRunning = true;

  try {
    let userFilter = {};
    if (userID) {
      const user = await User.findOne({
        where: { [Op.or]: [{ userID }, { id: isNaN(userID) ? 0 : Number(userID) }] },
        attributes: ["id"],
      });
      if (!user) {
        const err = new Error(`User ${userID} not found`);
        err.status = 404;
        throw err;
      }
      userFilter = { userId: user.id };
    }

    const userIds = [
      ...new Set(
        (await InvestmentTransaction.findAll({ where: { ...userFilter, type: "PAYOUT_TRANSFER" }, attributes: ["userId"] }))
          .map((r) => r.userId)
      ),
    ];

    const backupFile = path.join(BACKUP_DIR, `duplicate-payouts-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    const backup = [];
    const users = [];
    const skipped = [];
    const errors = [];
    let totalReversed = 0;
    let totalShortfall = 0;

    for (const uId of userIds) {
      const t = await sequelize.transaction();
      try {
        // Lock the wallet first and use locking reads below, so a second concurrent run waits and then sees
        // the rows this run already deleted (a plain read could use an older snapshot and deduct twice).
        const wallet = await Wallet.findOne({ where: { userId: uId }, transaction: t, lock: t.LOCK.UPDATE });
        if (!wallet) {
          await t.rollback();
          continue;
        }

        const user = await User.findByPk(uId, { attributes: ["id", "name", "userID"], transaction: t });
        const label = user?.userID || String(uId);

        const lastReset = await InvestmentTransaction.findOne({
          where: { userId: uId, type: "BALANCE_RESET" },
          order: [["id", "DESC"]],
          attributes: ["id"],
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        const payouts = await InvestmentTransaction.findAll({
          where: { userId: uId, type: "PAYOUT_TRANSFER", ...(lastReset ? { id: { [Op.gt]: lastReset.id } } : {}) },
          order: [["id", "ASC"]],
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        const byDate = new Map();
        for (const row of payouts) {
          const date = parseMeta(row.meta).date || toIstDateStr(row.createdAt);
          if (!byDate.has(date)) byDate.set(date, []);
          byDate.get(date).push(row);
        }

        const walletTopups = await WalletTransaction.findAll({
          where: { walletId: wallet.id, type: "CREDIT", reason: "TOPUP" },
          order: [["id", "ASC"]],
          transaction: t,
          lock: t.LOCK.UPDATE,
        });

        const dupInvRows = [];
        const dupWalletRows = [];
        const dates = [];
        for (const [date, rows] of byDate) {
          if (rows.length < 2) continue;

          const keepAmount = round2(rows[0].amount);
          if (rows.some((r) => round2(r.amount) !== keepAmount)) {
            skipped.push({ userID: label, date, reason: "payouts have different amounts, check manually" });
            continue;
          }

          const dateTopups = walletTopups.filter((w) => {
            const m = parseMeta(w.meta);
            return m.isPayoutTransfer && m.date === date && round2(w.amount) === keepAmount;
          });
          if (dateTopups.length !== rows.length) {
            skipped.push({ userID: label, date, reason: `${rows.length} payout rows but ${dateTopups.length} wallet rows, check manually` });
            continue;
          }

          dupInvRows.push(...rows.slice(1));
          dupWalletRows.push(...dateTopups.slice(1));
          dates.push({ date, times: rows.length, amountEach: keepAmount });
        }

        if (dupInvRows.length === 0) {
          await t.rollback();
          continue;
        }

        const extra = round2(dupInvRows.reduce((s, r) => s + Number(r.amount || 0), 0));
        const oldBalance = round2(wallet.balance);
        let newBalance = round2(oldBalance - extra);
        let shortfall = 0;
        if (newBalance < 0 && !allowNegative) {
          shortfall = round2(-newBalance);
          newBalance = 0;
        }

        const entry = {
          userId: uId,
          userID: user?.userID || null,
          name: user?.name || null,
          dates,
          extra,
          oldBalance,
          newBalance,
          shortfall,
          removeInvestmentTransactionIds: dupInvRows.map((r) => r.id),
          removeWalletTransactionIds: dupWalletRows.map((r) => r.id),
        };
        const record = () => {
          users.push(entry);
          totalReversed = round2(totalReversed + extra);
          totalShortfall = round2(totalShortfall + shortfall);
        };

        if (!apply) {
          await t.rollback();
          record();
          continue;
        }

        backup.push({
          userId: uId,
          userID: user?.userID || null,
          oldBalance,
          newBalance,
          shortfall,
          deletedInvestmentTransactions: dupInvRows.map((r) => r.toJSON()),
          deletedWalletTransactions: dupWalletRows.map((r) => r.toJSON()),
        });
        // Saved before anything is deleted, so a crash mid-way never loses rows
        fs.mkdirSync(BACKUP_DIR, { recursive: true });
        fs.writeFileSync(backupFile, JSON.stringify(backup, null, 2));

        await InvestmentTransaction.destroy({ where: { id: dupInvRows.map((r) => r.id) }, transaction: t });
        await WalletTransaction.destroy({ where: { id: dupWalletRows.map((r) => r.id) }, transaction: t });

        wallet.balance = newBalance;
        wallet.totalBalance = round2(newBalance + Number(wallet.spotBalance || 0) + Number(wallet.lockedBalance || 0));
        await wallet.save({ transaction: t });

        await t.commit();
        record();
      } catch (err) {
        await t.rollback();
        errors.push({ userId: uId, error: err.message });
      }
    }

    return {
      apply,
      allowNegative,
      affectedUsers: users.length,
      totalReversed,
      totalShortfall,
      backupFile: apply && backup.length > 0 ? backupFile : null,
      users,
      skipped,
      errors,
    };
  } finally {
    isRunning = false;
  }
}

module.exports = {
  fixDuplicatePayoutTransfers,
};
