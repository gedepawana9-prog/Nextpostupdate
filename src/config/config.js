require('dotenv').config();

module.exports = {
  port: process.env.PORT || 3000,
  dataDir: './data',
  configPath: './data/config.json',
  logsPath: './data/logs.json',
};