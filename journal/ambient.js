// Browser adapter for aura/ambient. No speech API with a remote fallback.
// Only public model files are fetched. Audio, metadata and words are sealed
// with the active workspace key before they enter IndexedDB.
(() => {
  'use strict';
  let current, opening = 0, dbPromise, library;
  const enc = new TextEncoder(), dec = new TextDecoder();
  const base = new URL('speech/', document.baseURI);
  class RecorderError extends Error {}
  const fail = message => { throw new RecorderError(message); };
  const request = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
  function db() {
    return dbPromise ||= new Promise((ok,no) => {
      const r = indexedDB.open('aura.ambient.v1',1);
      r.onupgradeneeded = () => r.result.createObjectStore('sealed',{keyPath:['scope','id']});
      r.onsuccess=()=>ok(r.result); r.onerror=()=>{dbPromise=null;no(r.error);};
    });
  }
  async function mutate(fn) {
    const d=await db(); return new Promise((ok,no)=>{
      const tx=d.transaction('sealed','readwrite'); tx.oncomplete=ok; tx.onabort=()=>no(tx.error);tx.onerror=()=>no(tx.error);
      fn(tx.objectStore('sealed'));
    });
  }
  const read = async (s,id) => request((await db()).transaction('sealed').objectStore('sealed').get([s.scope,id]));
  async function seal(s,id,bytes) {
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const value=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(`${s.scope}/${id}`)},s.key,bytes);
    return {scope:s.scope,id,iv,value};
  }
  async function open(s,id) {
    const record=await read(s,id); if(!record)fail('Clip unavailable');
    return crypto.subtle.decrypt({name:'AES-GCM',iv:record.iv,additionalData:enc.encode(`${s.scope}/${id}`)},s.key,record.value);
  }
  const assertActive = s => {if(!s || s!==current)fail('Recorder closed');};
  const stopTracks = s => {s.stream?.getTracks().forEach(t=>t.stop());s.stream=null;};
  const elapsed = s => Math.floor(s.offset+(s.state==='Recording'?performance.now()-s.since:0));
  function stopPlaying(s){if(s.player){s.player.pause();s.player.src='';s.player=null;}if(s.playUrl){URL.revokeObjectURL(s.playUrl);s.playUrl=null;}}
  async function finalize(s,next) {
    s.ticket++; clearTimeout(s.timer);
    const r=s.rec;
    if(!r){stopTracks(s);s.state=next;return;}
    const duration=Math.max(1,Math.round(performance.now()-s.since));
    s.state='Saving'; s.rec=null;
    const meta={clip:`${s.session}_${s.seq}`,session:s.session,sequence:s.seq++,offset:s.offset,duration,start:s.start,final:false,transcribed:false,mime:r.mimeType};
    s.offset+=duration;
    const stopped=new Promise((ok,no)=>{r.onstop=ok;r.onerror=()=>no(Error('Audio encoder failed'));});
    r.stop(); stopTracks(s);
    const work=(async()=>{
      await stopped;
      const blob=new Blob(r.parts,{type:r.mimeType});r.parts=[];
      if(!blob.size)fail('No audio captured');
      s.unsaved={meta,blob,next};
      await persistClip(s);
    })();
    s.finishing=work;
    try{await work;}catch(e){s.state='Save failed';throw e;}finally{s.finishing=null;}
  }
  async function persistClip(s){
    const {meta,blob,next}=s.unsaved;
    const rows=await Promise.all([seal(s,meta.clip+':audio',await blob.arrayBuffer()),seal(s,meta.clip+':meta',enc.encode(JSON.stringify(meta)))]);
    await mutate(store=>rows.forEach(row=>store.put(row)));
    s.meta.set(meta.clip,meta);s.state=next;s.unsaved=null;
  }
  async function start(s,fresh) {
    assertActive(s);
    if(document.hidden)fail('Keep the Aura tab visible, then start recording again.');
    if(s.finishing || s.unsaved || s.rec || s.state==='Starting' || (!fresh && s.state!=='Paused'))fail('The recorder is not ready. Finish saving the current clip before starting another.');
    if(!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)fail('Microphone recording is not supported. Use Chrome on HTTPS or localhost.');
    stopPlaying(s);
    const ticket=++s.ticket;s.state='Starting';
    try{
      const storage=await navigator.storage?.estimate?.();
      if(storage?.quota && storage.quota-storage.usage<8*1024*1024)fail('Not enough free browser storage.');
      assertActive(s);
      if(ticket!==s.ticket||document.hidden)fail('Capture cancelled.');
      const policy=document.permissionsPolicy||document.featurePolicy;
      if(policy?.allowsFeature?.('microphone')===false)fail('This page is not allowed to use the microphone. Open Aura directly in Chrome instead of the embedded preview.');
      let stream;
      try {stream=await navigator.mediaDevices.getUserMedia({video:false,audio:{channelCount:1,echoCancellation:true}});}
      catch(e){
        switch(e.name){
          case 'NotAllowedError':case 'SecurityError':
            fail('Microphone access was blocked. Open Aura directly in Chrome, allow Microphone in site settings, and check your system microphone privacy settings.');
            break;
          case 'NotFoundError':fail('No microphone found. Connect a microphone or select an input device in your system sound settings, then retry.');break;
          case 'NotReadableError':case 'AbortError':fail('The microphone could not start. Check the selected input device and close any app using it exclusively, then retry.');break;
          default:fail('The browser could not open the microphone. Check the input device in browser sound settings, then retry.');
        }
      }
      if(current!==s || document.hidden || ticket!==s.ticket){stream.getTracks().forEach(t=>t.stop());fail('Capture cancelled.');}
      s.stream=stream;
      if(fresh){s.session=crypto.randomUUID();s.seq=0;s.offset=0;s.start=Date.now();}
      const mimeType=['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'].find(t=>MediaRecorder.isTypeSupported(t));
      const r=new MediaRecorder(stream,mimeType?{mimeType,audioBitsPerSecond:32000}:{}); r.parts=[];
      r.ondataavailable=e=>{if(e.data.size)r.parts.push(e.data);};
      for(const track of stream.getAudioTracks())track.onended=()=>{if(s.rec===r)interrupt(s);};
      r.onerror=()=>interrupt(s); r.start(500);
      s.rec=r;s.since=performance.now();s.state='Recording';
      s.timer=setTimeout(()=>{if(current===s && s.rec===r)finalize(s,'Saved').catch(()=>{});},Math.max(1,300000-s.offset));
    }catch(e){stopTracks(s);if(ticket===s.ticket)s.state=fresh?'Idle':'Paused';throw e;}
  }
  function interrupt(s){if(s&&['Starting','Recording','Paused'].includes(s.state))finalize(s,'Interrupted').catch(()=>{});}
  document.addEventListener('visibilitychange',()=>{if(document.hidden){interrupt(current);if(current)stopPlaying(current);}});
  window.addEventListener('pagehide',()=>{interrupt(current);if(current)stopPlaying(current);});
  async function disable(s) {
    current=null;s.ticket++;stopPlaying(s);s.cancelDecode?.();s.model?.terminate();
    if(s.finishing)await s.finishing; else if(s.rec)await finalize(s,'Saved');else stopTracks(s);
  }
  function loadLibrary(){
    if(window.Vosk)return Promise.resolve();
    return library ||= new Promise((ok,no)=>{
      const script=document.createElement('script');script.src=new URL('vosk-0.0.8.js',base);
      script.onload=ok;script.onerror=()=>{library=null;no(Error('Speech engine download failed'));};document.head.appendChild(script);
    });
  }
  async function install(s) {
    if(s.model?.ready)return;
    await loadLibrary();assertActive(s);
    const model=new Vosk.Model(new URL('en-us-0.15.tar.gz',base).href,-2);
    s.model=model;
    await new Promise((ok,no)=>{
      const finish=good=>{clearTimeout(timer);s.cancelDecode=null;good?ok():no(Error('Local speech model unavailable'));};
      const timer=setTimeout(()=>finish(false),120000);s.cancelDecode=()=>finish(false);
      model.on('load',m=>finish(m.result));model.on('error',()=>finish(false));
    }).catch(e=>{model.terminate();s.model=null;throw e;});
    assertActive(s);
  }
  async function transcribe(s,id) {
    const m=s.meta.get(id);if(!m)fail('Unknown clip');
    if(m.transcribed)return JSON.parse(dec.decode(await open(s,id+':words')));
    if(!s.model?.ready)fail('Load the offline model first');
    const raw=await open(s,id+':audio');
    const pcm=await new OfflineAudioContext(1,1,16000).decodeAudioData(raw);assertActive(s);
    const r=new s.model.KaldiRecognizer(16000), words=[];
    try {
      r.setWords(true);
      await new Promise((ok,no)=>{
        const samples=pcm.getChannelData(0);let index=0,final=false;
        function finish(good){clearTimeout(timer);s.cancelDecode=null;good?ok():no(Error('Local transcription interrupted'));}
        const timer=setTimeout(()=>finish(false),180000);s.cancelDecode=()=>finish(false);
        function advance(){
          if(current!==s){finish(false);return;}
          if(index<samples.length){
            const stop=Math.min(index+16000,samples.length);const chunk=samples.subarray(index,stop);index=stop;r.acceptWaveformFloat(chunk,16000);
          }else if(!final){final=true;r.retrieveFinalResult();}
          else finish(true);
        }
        r.on('result',e=>{for(const w of e.result?.result||[])words.push({text:w.word,start:m.offset+Math.round(w.start*1000),end:m.offset+Math.round(w.end*1000)});advance();});
        r.on('partialresult',advance);r.on('error',()=>finish(false));advance();
      });
    }finally{r.remove();}
    assertActive(s);
    const meta={...m,transcribed:true};
    const rows=await Promise.all([seal(s,id+':words',enc.encode(JSON.stringify(words))),seal(s,id+':meta',enc.encode(JSON.stringify(meta)))]);
    assertActive(s);await mutate(store=>rows.forEach(row=>store.put(row)));s.meta.set(id,meta);return words;
  }
  async function dispatch(owner,method,args) {
    if(method==='enable'){
      const gen=++opening;if(current)await disable(current);
      if(!window.isSecureContext || !crypto.subtle)fail('Use HTTPS or localhost to open the recorder.');
      const key=await crypto.subtle.importKey('raw',Uint8Array.from(atob(args.key),c=>c.charCodeAt(0)),{name:'AES-GCM'},false,['encrypt','decrypt']);
      const scope=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(owner))),x=>x.toString(16).padStart(2,'0')).join('');
      const s={owner,scope,key,state:'Idle',offset:0,ticket:0,meta:new Map()};
      const store=(await db()).transaction('sealed').objectStore('sealed');
      const keys=await request(store.getAllKeys(IDBKeyRange.bound([scope,''],[scope,'\uffff'])));
      for(const [,id] of keys){if(id.endsWith(':meta')){const m=JSON.parse(dec.decode(await open(s,id)));s.meta.set(m.clip,m);}}
      if(gen!==opening)fail('Recorder closed');current=s;return true;
    }
    if(method==='disable'){opening++;if(current?.owner===owner)await disable(current);return true;}
    const s=current;if(!s||s.owner!==owner)fail('Recorder closed');
    switch(method){
      case 'permission':
        if(!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)fail('This browser cannot record audio here. Open Aura directly in Chrome using HTTPS or localhost.');
        return true; // Actual OS/browser permission is requested only in start().
      case 'start':if(args.consent!==true)fail('Consent required');await start(s,true);return true;
      case 'pause':if(s.rec)await finalize(s,'Paused');return true;
      case 'resume':await start(s,false);return true;
      case 'stop':await finalize(s,'Saved');return true;
      case 'retrySave':if(s.unsaved)await persistClip(s);return true;
      case 'state':return {state:s.state,elapsed:elapsed(s),model:!!s.model?.ready,session:s.session||null};
      case 'list':return Array.from(s.meta.values()).sort((a,b)=>a.start-b.start||a.sequence-b.sequence);
      case 'installModel':await install(s);return true;
      case 'transcribe':return transcribe(s,args.clip);
      case 'readCloudClip':{
        if(args.consent!==true||s.rec||s.finishing||s.state==='Paused')fail('Finish recording and approve cloud processing first.');
        const m=s.meta.get(args.clip);if(!m)fail('Unknown clip');
        const bytes=new Uint8Array(await open(s,m.clip+':audio'));assertActive(s);
        if(bytes.length>6*1024*1024)fail('Clip exceeds the cloud upload limit.');
        let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));
        return {mime:m.mime,data:btoa(binary)};
      }
      case 'play':{
        stopPlaying(s);const m=s.meta.get(args.clip);if(!m)fail('Unknown clip');
        const bytes=await open(s,args.clip+':audio');assertActive(s);if(document.hidden)fail('Open this tab to listen');
        s.playUrl=URL.createObjectURL(new Blob([bytes],{type:m.mime}));s.player=new Audio(s.playUrl);
        if(Number.isFinite(args.at))s.player.currentTime=Math.max(0,Math.min(m.duration-1,args.at-m.offset))/1000;
        s.player.onended=()=>stopPlaying(s);await s.player.play();return true;
      }
      case 'stopPlayback':stopPlaying(s);return true;
      case 'delete':{
        stopPlaying(s);const ids=Array.from(s.meta.values()).filter(m=>m.session===args.session).map(m=>m.clip);
        await mutate(store=>ids.forEach(id=>[':audio',':meta',':words'].forEach(suffix=>store.delete([s.scope,id+suffix]))));
        ids.forEach(id=>s.meta.delete(id));return true;
      }
      case 'search':{
        const hits=[];const terms=args.query.toLowerCase().trim().split(/\s+/);
        for(const m of s.meta.values()){if(!m.transcribed)continue;assertActive(s);const text=JSON.parse(dec.decode(await open(s,m.clip+':words'))).map(w=>w.text).join(' ').toLowerCase();
          if(terms.every(t=>text.includes(t)))hits.push(m.clip);}
        return hits;
      }
      default:fail('Unknown recorder operation');
    }
  }
  window.auraAmbient=async(owner,method,encoded)=>{
    try{return JSON.stringify(await dispatch(owner,method,JSON.parse(encoded)));}
    catch(e){
      // Return only app-owned guidance, never raw browser errors or device labels.
      const fallback=({start:'The audio encoder could not start. Try recording in Chrome.',resume:'Could not resume recording. Try again in Chrome.',
        installModel:'The local speech model could not load. Check the connection and available browser storage. You can record without the model.',
        transcribe:'Could not transcribe this clip. Try playing it first, then retry transcription.',
        play:'Could not play the clip. Keep this tab visible and try again.'})[method] || 'The browser could not complete this recorder action. Please try again.';
      return JSON.stringify({ambientError:e instanceof RecorderError?e.message:e?.name==='QuotaExceededError'?'Browser storage is full. Free disk space and retry saving before leaving this page.':fallback});
    }
  };
})();
