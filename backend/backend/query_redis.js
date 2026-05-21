const Redis = require('ioredis');
const dotenv = require('dotenv');
dotenv.config();

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

async function checkRedis() {
  const redis = new Redis(redisUrl);
  try {
    console.log('Connecting to Redis...');
    const keys = await redis.keys('*');
    console.log(`Total Redis Keys: ${keys.length}\n`);

    console.log('--- Key Details ---');
    for (const key of keys) {
      const type = await redis.type(key);
      let size = '';
      if (type === 'string') {
        size = `(value: ${await redis.get(key)})`;
      } else if (type === 'list') {
        size = `(len: ${await redis.llen(key)})`;
      } else if (type === 'zset') {
        size = `(size: ${await redis.zcard(key)})`;
      } else if (type === 'set') {
        size = `(size: ${await redis.scard(key)})`;
      } else if (type === 'hash') {
        size = `(fields: ${Object.keys(await redis.hgetall(key)).length})`;
      }
      console.log(`Key: ${key.padEnd(50)} | Type: ${type.padEnd(8)} | ${size}`);
    }
  } catch (err) {
    console.error('Redis error:', err);
  } finally {
    redis.disconnect();
  }
}

checkRedis();
