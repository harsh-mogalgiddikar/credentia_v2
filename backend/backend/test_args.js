const { retrievePoolInfo, TestnetPools } = require('@folks-finance/algorand-sdk');
const algosdk = require('algosdk');

async function test() {
  const client = new algosdk.Algodv2('', 'https://testnet-api.algonode.cloud', '443');
  try {
    const poolInfo = await retrievePoolInfo(client, TestnetPools.ALGO);
    console.log('interest object:', JSON.stringify(poolInfo.interest, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2));
    console.log('variableBorrow object:', JSON.stringify(poolInfo.variableBorrow, (k, v) => typeof v === 'bigint' ? v.toString() : v, 2));
  } catch (err) {
    console.error(err);
  }
}

test();
