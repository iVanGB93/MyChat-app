/** Bounded derived-avatar cache shared by screens. Clear on avatar changes and
 * account lock/switch; an old asynchronous read must never refill a cleared cache. */
export function createAvatarSnapshotCache(d:{read(owner:string,peer:string):Promise<string|null>;current(owner:string):boolean},limit=128){
 const values=new Map<string,string|null>(),pending=new Map<string,Promise<string|null>>();
 return {
  clear(){values.clear();pending.clear();},
  invalidate(owner:string,peer:string){const key=owner+':'+peer;values.delete(key);pending.delete(key);},
  peek(owner:string,peer:string){return d.current(owner)?values.get(owner+':'+peer):undefined;},
  read(owner:string,peer:string):Promise<string|null>{
   if(!d.current(owner))return Promise.resolve(null);
   const key=owner+':'+peer,cached=values.get(key);
   if(cached!==undefined){values.delete(key);values.set(key,cached);return Promise.resolve(cached);}
   const existing=pending.get(key);if(existing)return existing;
   const promise=Promise.resolve().then(()=>d.read(owner,peer)).then(value=>{
    if(pending.get(key)!==promise||!d.current(owner))return null;
    if(limit>0){if(values.size>=limit)values.delete(values.keys().next().value!);values.set(key,value);}
    return value;
   }).finally(()=>{if(pending.get(key)===promise)pending.delete(key);});
   pending.set(key,promise);return promise;
  },
 };
}
