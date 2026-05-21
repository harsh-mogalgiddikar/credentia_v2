const algosdk = require('algosdk');
const dotenv = require('dotenv');
dotenv.config();

const indexerServer = process.env.INDEXER_SERVER || 'https://testnet-idx.algonode.cloud';
const indexerPort = process.env.INDEXER_PORT || '443';
const indexerToken = process.env.INDEXER_TOKEN || '';

const indexerClient = new algosdk.Indexer(indexerToken, indexerServer, indexerPort);

async function test() {
  const platform = 'CFZRI425PCKOE7PN3ICOQLFHXQMB2FLM45BYLEHXVLFHIQCU2NDCFKIHM4';
  const query = indexerClient.lookupAccountTransactions(platform);
  // List all keys/methods on query
  let obj = query;
  let properties = new Set();
  do {
    Object.getOwnPropertyNames(obj).forEach(item => properties.add(item));
  } while ((obj = Object.getPrototypeOf(obj)));
  console.log('Query prototype methods:', Array.from(properties).filter(p => typeof query[p] === 'function'));
}
test();
