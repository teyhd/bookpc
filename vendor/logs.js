import fs from 'fs-extra'
import path from 'path'

import request from 'request'
import urlencode from 'urlencode'
import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export let appDir = __dirname;

function curdate(minute){
    minute = (minute < 10) ? '0' + minute : minute;
    return minute;
  }
  
export function mlog (par) {
    let datecreate = new Date();
    let texta = `\n ${curdate(datecreate.getHours())}:${curdate(datecreate.getMinutes())}:${curdate(datecreate.getSeconds())}`;
    let obj = arguments;
  
    for (const key in obj) {
      if (typeof obj[key]=='object') {
        for (const keys in obj[key]){
          texta = `${texta} \n ${keys}:${obj[key][keys]}`
        }
      } else {
        texta = `${texta} ${obj[key]}`
      }
      
    } 
    fs.outputFileSync(path.join(appDir,'logs',`${curdate(datecreate.getDate())}.${curdate(datecreate.getMonth()+1)} log.txt`),
    texta,
    {
      encoding: "utf8",
      flag: "a+",
    });
  
    console.log(texta);
    return texta
  }

export function say(msg,all=true) {
  const tgnum = (process.env.BOOKPC_NOTIFY_RECIPIENTS ?? '').split(',').map(id => id.trim()).filter(Boolean)
  if (!process.env.BOOKPC_NOTIFY_URL || tgnum.length === 0) return
  if (all===true){
    tgnum.forEach(element => {
      setTimeout(() => sendtg(element,msg), 1500);
    });
  } else{
    setTimeout(() => sendtg(tgnum[0],msg), 1500);
  }
  
}

function sendtg(num,msg) {
    request(`${process.env.BOOKPC_NOTIFY_URL}?msg=${urlencode(msg)}&num=${urlencode(num)}`)
}


