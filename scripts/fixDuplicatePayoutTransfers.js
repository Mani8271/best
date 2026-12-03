/**
 * One-time fix for duplicate bi-monthly payout transfers (see utils/duplicatePayoutFixer.js).
 * Same logic as POST /api/investment/admin/fix-duplicate-payouts.
 *
 * Usage:
 *   node scripts/fixDuplicatePayoutTransfers.js                     # dry run, all users
 *   node scripts/fixDuplicatePayoutTransfers.js --user=SD929025     # dry run, one user
 *   node scripts/fixDuplicatePayoutTransfers.js --apply             # writes changes
 *   node scripts/fixDuplicatePayoutTransfers.js --apply --allow-negative
 */
const { sequelize } = require("../config/db.js");
const { fixDuplicatePayoutTransfers } = require("../utils/duplicatePayoutFixer.js");

const APPLY = process.argv.includes("--apply");
const ALLOW_NEGATIVE = process.argv.includes("--allow-negative");
const userArg = process.argv.find((a) => a.startsWith("--user="));
const ONLY_USER = userArg ? userArg.slice("--user=".length).trim() : null;

(async () => {
  try {
    await sequelize.authenticate();
    console.log(`${APPLY ? "APPLY" : "DRY RUN"} — duplicate payout transfers${ONLY_USER ? ` for ${ONLY_USER}` : ""}\n`);

    const result = await fixDuplicatePayoutTransfers({ apply: APPLY, allowNegative: ALLOW_NEGATIVE, userID: ONLY_USER });

    for (const u of result.users) {
      const dates = u.dates.map((d) => `${d.date} x${d.times} (₹${d.amountEach} each)`).join(", ");
      console.log(
        `user=${u.userID || u.userId} (${u.name || "-"}) ${dates} | extra ₹${u.extra} | ` +
        `Available ₹${u.oldBalance} -> ₹${u.newBalance}${u.shortfall ? ` | already withdrawn, not recovered: ₹${u.shortfall}` : ""}`
      );
    }
    for (const s of result.skipped) console.log(`  SKIP user=${s.userID} ${s.date}: ${s.reason}`);
    for (const e of result.errors) console.error(`ERROR user=${e.userId}: ${e.error}`);
    if (result.backupFile) console.log(`\nBackup of deleted rows & old balances: ${result.backupFile}`);

    console.log(`\n${APPLY ? "APPLIED" : "DRY RUN"}: ${result.affectedUsers} user(s)`);
    console.log(`  Extra payout credited:         ₹${result.totalReversed}`);
    console.log(`  Already withdrawn (shortfall): ₹${result.totalShortfall}`);
    if (!APPLY && result.affectedUsers > 0) console.log("Re-run with --apply to write changes.");
    process.exit(0);
  } catch (err) {
    console.error("fixDuplicatePayoutTransfers failed:", err.message);
    process.exit(1);
  }
})();
