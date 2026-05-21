const { retrievePoolInfo, calcDepositInterestRate, TestnetPools } = require('@folks-finance/algorand-sdk');
const algosdk = require('algosdk');

async function test() {
  const server = 'https://testnet-api.algonode.cloud';
  const port = '443';
  const token = '';
  const client = new algosdk.Algodv2(token, server, port);

  try {
    const pool = TestnetPools.ALGO;
    console.log('Retrieving pool info...');
    const poolInfo = await retrievePoolInfo(client, pool);
    console.log('Pool Info retrieved successfully!');
    
    // Log poolInfo keys to check types
    console.log('poolInfo keys:', Object.keys(poolInfo));
    
    console.log('Calculating deposit interest rate...');
    const rate = calcDepositInterestRate(poolInfo);
    console.log('Raw Rate:', rate.toString());
    console.log('Rate as decimal:', Number(rate) / 1e16);
  } catch (err) {
    console.error('Error testing Folks pool info:', err);
  }
}

test();
