const algosdk = require('algosdk');
const dotenv = require('dotenv');
dotenv.config();

const server = process.env.ALGOD_SERVER || 'https://testnet-api.algonode.cloud';
const port = process.env.ALGOD_PORT || '443';
const token = process.env.ALGOD_TOKEN || '';

const client = new algosdk.Algodv2(token, server, port);

async function checkTx() {
  const txId = 'XEQPKVIK3HDUPNKFZ4XLPNNHPOBAKFGVJY5OCZDPIIRQ5URRUZZA';
  try {
    console.log(`Querying Algorand Testnet for Tx: ${txId}...`);
    const status = await client.pendingTransactionInformation(txId).do();
    const stringified = JSON.stringify(status, (key, value) => 
      typeof value === 'bigint' ? value.toString() : value, 
      2
    );
    console.log('Pending/Confirmed Tx Info:', stringified);
  } catch (err) {
    console.error('Error fetching transaction info:', err);
  }
}

checkTx();
