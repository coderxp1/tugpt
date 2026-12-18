import {redirect} from 'next/navigation';
import {origins} from '@/lib/sso/core';
export default async function Login({searchParams}:{searchParams:Promise<Record<string,string|undefined>>}){
 const p=await searchParams;
 const loginUrl=`${origins().site}/login.html?dashboard=1`;
 if(p.signed_out==='1')return <main className="mx-auto max-w-lg p-8"><h1>Signed out of Dashboard</h1><p>Your website session is unchanged.</p><a href={loginUrl}>Return through TuGPT</a></main>;
 redirect(loginUrl);
}
