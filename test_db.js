require('dotenv').config();
const { connectDB, query, closeDB } = require('./src/utils/connectDB');

async function testConnection() {
  try {
    console.log('🔄 Đang thử kết nối PostgreSQL theo cấu hình trong .env ...');
    await connectDB();
    const res = await query('SELECT NOW() AS server_time');
    console.log('✅ KẾT NỐI POSTGRESQL THÀNH CÔNG! Server time:', res.rows[0].server_time);
    await closeDB();
    process.exit(0);
  } catch (err) {
    console.error('❌ LỖI KẾT NỐI POSTGRESQL:', err.message);
    process.exit(1);
  }
}

testConnection();
