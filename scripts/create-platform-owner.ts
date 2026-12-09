import pg from "pg";
import readline from "node:readline";
import {loadEnv} from "../src/config/env";
import {createPlatformAdmin,AdminError} from "../src/auth/admins";
const rl=readline.createInterface({input:process.stdin,output:process.stdout,terminal:Boolean(process.stdin.isTTY)});
const queue:string[]=[];let waiting:((line:string)=>void)|null=null;let hidden=false;const internal=rl as unknown as {_writeToOutput:(s:string)=>void};const echo=internal._writeToOutput.bind(rl);internal._writeToOutput=(s)=>{if(!hidden)echo(s);else if(/[\r\n]/.test(s))echo("\r\n")};rl.on("line",line=>{if(waiting){const w=waiting;waiting=null;w(line)}else queue.push(line)});
function ask(q:string,secret=false):Promise<string>{process.stdout.write(q);hidden=secret&&Boolean(process.stdin.isTTY);return new Promise(resolve=>{const done=(line:string)=>{hidden=false;resolve(line)};const queued=queue.shift();if(queued!==undefined)done(queued);else waiting=done})}
const env=loadEnv();const pool=new pg.Pool({connectionString:env.CONTROL_DATABASE_URL,max:1});
try{
 const owners=Number((await pool.query("SELECT count(*)::int n FROM platform_admins WHERE role='owner' AND is_active=true")).rows[0].n);
 if(owners)throw new AdminError("An active platform owner already exists. Use the Administrators page to manage roles.");
 const email=await ask("Initial platform owner email: ");const password=await ask("Password (at least 12 characters, hidden): ",true);const again=await ask("Repeat password: ",true);if(password!==again)throw new AdminError("Passwords do not match.");
 const admin=await createPlatformAdmin(pool,email,password);await pool.query("UPDATE platform_admins SET role='owner' WHERE id=$1",[admin.id]);await pool.query("INSERT INTO audit_log(actor,action,detail) VALUES($1,'admin.bootstrap_owner',$2)",[admin.email,JSON.stringify({role:"owner"})]);console.log(`Created initial platform owner ${admin.email}.`);
}catch(e){if(e instanceof AdminError){console.error(e.message);process.exitCode=1}else throw e}finally{rl.close();await pool.end()}
