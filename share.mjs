// Feed transport only. No access to order state or credentials for Massive.
import net from 'node:net';
import {createHmac,timingSafeEqual} from 'node:crypto';
export class Share {
 constructor({original,send,online}){
  this.original=original; this.send=send; this.online=online;
  this.paperOnly=new Set(); this.extra=new Set(); this.confirmed=new Set();
  this.host=process.env.DART_RELAY_HOST; this.secret=process.env.DART_RELAY_SECRET;
  if(this.host && this.secret?.length>=32)this.join();
 }
 sign(x){return createHmac('sha256',this.secret).update(x).digest('hex')}
 join(){
  const s=net.connect({host:this.host,port:Number(process.env.DART_RELAY_PORT||9843)});
  this.client=s;
  let buf='',nonce,id,extended=false;
  s.setKeepAlive(true,10000);
  s.on('connect',()=>console.log('[relay] private transport connected'));
  s.on('error',()=>s.destroy());
  s.on('close',()=>{
   clearInterval(this.pulse);
   this.active=false;
   for(const c of this.extra)if(c.startsWith('Q.')||!this.original.has(c.slice(2))){
    this.confirmed.delete(c);
    if(this.online())this.send({action:'unsubscribe',params:c});
   }
   this.extra.clear();
   setTimeout(()=>this.join(),3000).unref();
  });
  s.on('data',b=>{
   buf+=b.toString();
   if(buf.length>9966)return s.destroy();
   while(buf.includes('\n')){
    const cut=buf.indexOf('\n'),line=buf.slice(0,cut);buf=buf.slice(cut+1);
    if(!nonce){
     if(!/^[a-f0-9]{64}$/.test(line))return s.destroy();
     nonce=line;s.write('P '+this.sign('P'+nonce)+'\n');continue;
    }
    if(!id){
     id=line.split(' ')[0];
     if(!/^[a-f0-9]{64}$/.test(id)||line!==id+' '+this.sign('pair'+nonce+id))return s.destroy();
     continue;
    }
    if(extended||!this.online())return s.destroy();
    const extending=Boolean(this.active);
    const [mac,...parts]=line.split(' '),symbols=parts.join(' ').split(',');
    if(!extending && parts.length===1 && parts[0]==='probe' && mac===this.sign('list'+id+'probe')){
     s.end(this.sign('online'+id)+'\n');return;
    }
    if(!/^[a-f0-9]{64}$/.test(mac)||!timingSafeEqual(Buffer.from(mac),Buffer.from(this.sign((extending?'afternoon':'list')+id+symbols.join(','))))||
       symbols.length<150||symbols.length>(extending?150:300)||new Set(symbols).size!==symbols.length||symbols.some(x=>!/^[A-Z0-9.\-]{1,32}$/.test(x)))return s.destroy();
    if(extending)extended=true;
    else {
    this.active=true;console.log('[relay] authenticated paper subscriber');
    this.pulse=setInterval(()=>this.write('[]'),2000);
    }
    const known=[],request=[];
    for(const symbol of symbols)for(const kind of ['T','Q']){
     const c=kind+'.'+symbol;
     if(this.extra.has(c)){
      if(this.confirmed.has(c))known.push(c);
      continue;
     }
     this.extra.add(c);
     if(kind==='T'&&!this.original.has(symbol))this.paperOnly.add(symbol);
     if(kind==='T'&&this.original.has(symbol)&&this.confirmed.has(c))known.push(c);
     else request.push(c);
    }
    this.ack(known);
    if(request.length)this.send({action:'subscribe',params:request.join(',')});
   }
  });
 }
 relinquish(symbol){if(this.keep("T."+symbol))this.paperOnly.add(symbol)}
 claim(symbol){this.paperOnly.delete(symbol)}
 keep(c){return this.extra.has(c)}
 drop(c){this.confirmed.delete(c)}
 reset(){this.confirmed.clear();this.paperOnly.clear();if(this.active){this.active=false;this.extra.clear();this.client.destroy()}}
 ack(names){
  if(names.length)this.write(JSON.stringify([{ev:'status',status:'success',message:'subscribed to: '+names.join(',')}]));
 }
 status(f){
  const match=/^subscribed to:\s*(.*)$/i.exec(f.message||'');
  if(f.status!=='success'||!match)return;
  const ack=[];
  for(const c of match[1].split(',').map(x=>x.trim())){
   if(this.extra.has(c))ack.push(c);
   if(this.extra.has(c)||(c.startsWith('T.')&&this.original.has(c.slice(2))))this.confirmed.add(c);
  }
  this.ack(ack);
 }
 write(raw){
  const s=this.client;
  if(!this.active||s.destroyed)return;
  if(s.writableLength>4*1024*1024||Buffer.byteLength(raw)>16*1024*1024)return s.destroy();
  const len=Buffer.alloc(4);len.writeUInt32BE(Buffer.byteLength(raw));
  s.cork();s.write(len);s.write(raw);s.uncork();
 }
}
