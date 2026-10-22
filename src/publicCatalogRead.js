import { setTimeout as delay } from 'node:timers/promises';

// A transient response must not remove a catalog entry for a whole refresh
// interval. Retry anonymously within the existing refresh deadline. Never
// retain old metadata after a denied/revoked read or use service credentials.
export async function readPublicCatalogDocument(read,url,options,{wait=delay}={}){
  for(let attempt=0;attempt<3;attempt++){
    try{return await read(url,options);}
    catch(error){
      const status=Number(error.status||0);
      const transient=[404,408,425,429,500,502,503,504].includes(status)||(!status&&/timed out|timeout|ECONNRESET|EAI_AGAIN|ENOTFOUND|socket hang up/i.test(error.message||''));
      if(!transient||attempt===2||options?.signal?.aborted)throw error;
      await wait(150*(attempt+1),undefined,{signal:options?.signal});
    }
  }
}
