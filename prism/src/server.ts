import dotenv from 'dotenv';
import express from 'express';

const { error: envError } = dotenv.config({
  path: new URL('../.env', import.meta.url),
  quiet: true,
});
if (envError && envError.code !== 'ENOENT') {
  throw envError;
}

const app = express();
const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? '3000');

if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('PORT must be an integer between 1 and 65535.');
}

app.get('/health', (_request, response) => {
  response.json({ status: 'ok' });
});

app.listen(port, host, (error) => {
  if (error) {
    console.error('Failed to start Prism:', error.message);
    process.exitCode = 1;
    return;
  }

  console.log(`Prism is listening on ${host}:${port}`);
});
