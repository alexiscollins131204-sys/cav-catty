const express = require('express');

function startWebServer() {
  const app = express();
  const PORT = process.env.PORT || 3000;

  app.get('/', (req, res) => {
    res.send('🐱 CAV Catty Bot đang hoạt động!');
  });

  app.get('/ping', (req, res) => {
    res.json({
      status: 'online',
      bot: 'CAV Catty',
      timestamp: new Date().toISOString(),
      message: '✅ CAV Catty đang hoạt động!'
    });
  });

  app.listen(PORT, () => {
    console.log(`🌐 CAV Catty web server đang chạy trên port ${PORT}`);
  });
}

module.exports = startWebServer;
