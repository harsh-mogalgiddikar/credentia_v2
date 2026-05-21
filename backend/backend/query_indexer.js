const algosdk = require('algosdk');
const dotenv = require('dotenv');
dotenv.config();

const indexerServer = process.env.INDEXER_SERVER || 'https://testnet-idx.algonode.cloud';
const indexerPort = process.env.INDEXER_PORT || '443';
const indexerToken = process.env.INDEXER_TOKEN || '';

const indexerClient = new algosdk.Indexer(indexerToken, indexerServer, indexerPort);

async function checkTransactions() {
  const platform = 'CFZRI425PCKOE7PN3ICOQLFHXQMB2FLM45BYLEHXVLFHIQCU2NDCFKIHM4';
  try {
    console.log('Fetching indexer transactions for platform wallet:', platform);
    const response = await indexerClient.lookupAccountTransactions(platform).limit(20).do();
    
    console.log(`Total transactions fetched: ${response.transactions.length}`);
    if (response.transactions.length > 0) {
      const replacer = (key, value) => typeof value === 'bigint' ? value.toString() : value;
      console.log('Sample transaction 0:', JSON.stringify(response.transactions[0], replacer, 2));
      console.log('Sample transaction 1:', JSON.stringify(response.transactions[1], replacer, 2));
    }
  } catch (err) {
    console.error('Indexer error:', err);
  }
}

checkTransactions();
