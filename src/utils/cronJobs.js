const cron = require('node-cron');
const { TIMEZONE, ANNOUNCE_HOUR, ANNOUNCE_MINUTE } = require('../config/competition');
const { checkAndFinalizeAllGuilds } = require('./monthlyManager');

/**
 * Register all scheduled tasks for CAV Catty.
 * Checks every minute in Asia/Ho_Chi_Minh so months with 28, 29, 30, or 31 days
 * automatically announce at the end of their exact last day (23:59) and reset points.
 *
 * @param {import('discord.js').Client} client
 */
function registerCronJobs(client) {
  // Run an immediate catch-up check on startup in case the bot was offline at month end
  checkAndFinalizeAllGuilds(client).catch(err => {
    console.error('[Startup Monthly Check Lỗi]:', err);
  });

  // Check every minute
  cron.schedule('* * * * *', async () => {
    await checkAndFinalizeAllGuilds(client);
  }, {
    timezone: TIMEZONE
  });

  const hh = String(ANNOUNCE_HOUR).padStart(2, '0');
  const mm = String(ANNOUNCE_MINUTE).padStart(2, '0');
  console.log(`⏰ [CAV Catty] Đã bật lịch tự động tổng kết cuối tháng lúc ${hh}:${mm} (${TIMEZONE}).`);
}

module.exports = registerCronJobs;
