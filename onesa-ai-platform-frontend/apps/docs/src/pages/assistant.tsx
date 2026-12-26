import React,{useState} from 'react';
import Layout from '@theme/Layout';
import Link from '@docusaurus/Link';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';

function PublicHelp() {
  return <Layout title="Onesa AI documentation help and troubleshooting"
    description="Find answers about Onesa AI sign-in, local setup, mock replies, missing Knowledge results and API sessions.">
    <main className="portal-page">
      <h1>Get help with Onesa AI</h1>
      <p>Search the guides by symptom or start with a question below. This public guide works without signing in. Live questions require an authenticated documentation gateway.</p>
      <section className="step">
        <h2>How do I start a local workspace?</h2>
        <p>Follow the <Link to="/docs/public/quickstart">Docker quickstart</Link> from the repository root. If the sign-in screen does not load, run <code>docker compose ps</code> and check database readiness and migrations before restarting services.</p>
      </section>
      <section className="step">
        <h2>Why does Chat give a mock response?</h2>
        <p>Fresh local installations start with a deterministic mock. Check the inference badge on a new conversation, then compare your configuration with the <Link to="/docs/public/models">supported model integrations</Link>. Changing the interface language leaves the model unchanged.</p>
      </section>
      <section className="step">
        <h2>Why is my Knowledge search empty?</h2>
        <p>Open the document with the account that uploaded it. Search for a distinctive phrase from the file and check the cited excerpt. Try the <Link to="/tutorials">sample upload and search exercise</Link> to isolate a document-specific issue.</p>
      </section>
      <section className="step">
        <h2>Why did an API request fail after sign-in?</h2>
        <p>Sign in again if your session expired. For changes, check that your request uses the configured application origin and the CSRF header for that session. Compare with the <Link to="/docs/public/examples">API examples</Link> and <Link to="/docs/public/troubleshooting">troubleshooting guide</Link>.</p>
      </section>
    </main>
  </Layout>;
}

export default function Assistant(){const {siteConfig}=useDocusaurusContext();const [question,setQuestion]=useState(''),[busy,setBusy]=useState(false),[answer,setAnswer]=useState<{answer?:string;sources?:{title:string;url:string}[];backend?:string;notice?:string}>(),[error,setError]=useState('');async function ask(e:React.FormEvent){e.preventDefault();setBusy(true);setError('');const csrf=document.cookie.split('; ').find(x=>x.startsWith('onesa_csrf='))?.split('=')[1]||'';try{const r=await fetch('/assistant',{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':csrf},body:JSON.stringify({query:question})});if(!r.ok)throw new Error(r.status===401?'Sign in to Onesa AI first.':r.status===403?'Documentation access or CSRF check rejected.':'Documentation assistance is unavailable.');setAnswer(await r.json());}catch(e){setError((e as Error).message);}finally{setBusy(false);}}
if(siteConfig.customFields?.scope==='public' && siteConfig.customFields?.assistantAvailable!==true) return <PublicHelp/>;
if(siteConfig.customFields?.assistantAvailable!==true)return <Layout title="Documentation assistant unavailable"><main className="portal-page"><h1>Documentation assistant unavailable</h1><p>This documentation site provides guides, search and read-only API reference. Authenticated documentation assistance requires a separately deployed gateway; it is not available on this host.</p><a href={siteConfig.customFields?.scope==='internal'?'/onboarding':'/docs/public/introduction'}>Browse the documentation</a></main></Layout>;return <Layout title="Documentation assistant"><main className="portal-page"><div className="eyebrow">ONESA KNOWLEDGE + SHARED INFERENCE</div><h1>Ask the documentation.</h1><p>Answers retrieve only this portal's approved sources. Sign in through <a href={String(siteConfig.customFields?.appUrl)}>Onesa AI</a>; internal sources additionally require engineering access. No source identifiers or retrieval scope can be supplied by this interface.</p><form onSubmit={ask}><label htmlFor="question">Documentation question</label><textarea id="question" value={question} onChange={e=>setQuestion(e.target.value)} maxLength={4000} rows={4} style={{width:'100%'}}/><button disabled={busy||!question.trim()}>{busy?'Retrieving and generating…':'Ask Onesa'}</button></form>{error&&<p role="alert">{error}</p>}{answer&&<section className="component-detail"><p>Backend: {answer.backend} {answer.backend==='mock'?'— deterministic mock, no real AI':''}</p><p style={{whiteSpace:'pre-wrap'}}>{answer.answer}</p><ul>{answer.sources?.map((s,i)=><li key={s.url+i}><a href={s.url}>[{i+1}] {s.title}</a></li>)}</ul><small>{answer.notice}</small></section>}</main></Layout>;}
