import React from 'react';
import {createRoot} from 'react-dom/client';
import {privateKeyToAccount} from 'viem/accounts';
import {TinyCloudWeb} from '/@fs/home/tinycloud/github/tinycloud-dev/worktrees/js-sdk/skgbafa/tc-2205-home-feed-loop/packages/web-sdk/dist/index.mjs';
import {FeedView} from '../src/feed/FeedView';
import '../src/index.css';
import fixture from './feed-fixture.json';
const account=privateKeyToAccount(fixture.privateKey.startsWith('0x')?fixture.privateKey:`0x${fixture.privateKey}`);
const provider={
 on(){},removeListener(){},
 async request({method,params=[]}: {method:string;params?:unknown[]}){
  if(method==='eth_chainId')return '0x1';
  if(method==='eth_accounts'||method==='eth_requestAccounts')return [account.address];
  if(method==='wallet_switchEthereumChain')return null;
  if(method==='personal_sign'){
   const value=params[0];
   if(typeof value!=='string'||!/^0x[0-9a-f]*$/i.test(value))throw new Error('Expected hexadecimal signable message');
   const raw=value as `0x${string}`; // Validated hexadecimal above.
   return account.signMessage({message:{raw}});
  }
  throw new Error(`Synthetic rehearsal provider does not implement ${method}`);
 }
};
async function start(){
 const tcw=await TinyCloudWeb.create({provider,tinycloudHosts:[`${location.origin}/__node`],manifest:fixture.manifest,spacePrefix:'applications',autoBootstrapAccount:false,includeAccountRegistryPermissions:false,autoDiscoverLocalNode:false,ui:false});
 await tcw.signIn();
 createRoot(document.getElementById('root')!).render(<><aside style={{padding:12,background:'#fff7d6',color:'#352900'}}>Synthetic local-node rehearsal — real Home component, SQLite, grants and hooks. No production account.</aside><FeedView tcw={tcw}/></>);
 Object.defineProperty(window,'__feedRehearsal',{value:{tcw,spaceId:tcw.spaceId,synthetic:true},configurable:true});
}
start().catch(error=>{document.getElementById('root')!.textContent=`Real rehearsal failed: ${error.message}`;console.error(error);});
