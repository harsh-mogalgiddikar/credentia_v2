const Redis = require('ioredis');
const dotenv = require('dotenv');
dotenv.config();

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

async function checkJobs() {
  const redis = new Redis(redisUrl);
  try {
    console.log('Fetching completed jobs...');
    
    // 1. Job tasks
    const jobIds = await redis.zrange('bull:job_tasks:completed', 0, -1);
    console.log('Completed Job Task IDs:', jobIds);
    for (const id of jobIds) {
      const job = await redis.hgetall(`bull:job_tasks:${id}`);
      console.log(`Job Task ID ${id}:`, {
        name: job.name,
        data: job.data,
        opts: job.opts,
        processedOn: job.processedOn,
        finishedOn: job.finishedOn,
        returnValue: job.returnvalue
      });
    }

    // 2. Oracle tasks completed
    const oracleIds = await redis.zrange('bull:oracle_tasks:completed', 0, -1);
    console.log('\nCompleted Oracle Task IDs:', oracleIds);
    for (const id of oracleIds) {
      const job = await redis.hgetall(`bull:oracle_tasks:${id}`);
      console.log(`Oracle Task ID ${id}:`, {
        name: job.name,
        data: job.data,
        processedOn: job.processedOn,
        finishedOn: job.finishedOn,
        returnValue: job.returnvalue
      });
    }

  } catch (err) {
    console.error('Redis error:', err);
  } finally {
    redis.disconnect();
  }
}

checkJobs();
