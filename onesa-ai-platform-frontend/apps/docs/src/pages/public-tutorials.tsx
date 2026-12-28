import React, {useEffect, useState} from 'react';
import Layout from '@theme/Layout';
import Link from '@docusaurus/Link';

const lessons = [
  ['authentication', 'Sign in to Onesa AI',
    'On the hosted application, choose Continue with Onesa and sign in through the Company Portal.',
    'Chat opens under your account. If you need a local test account, use the next step.'],
  ['registration', 'Create a local test account',
    'Start the local quickstart, choose Create an account and enter synthetic development details.',
    'The authenticated Chat view opens. Keep using this account for the remaining exercises.'],
  ['chat', 'Send a message and reopen it',
    'Choose New conversation, send a short question and wait for the reply. Reopen the conversation from history.',
    'Your message and the completed reply appear together. Check the inference badge to distinguish a mock reply from a model response.'],
  ['knowledge', 'Find a phrase in an uploaded document',
    'Create a small TXT file containing “The orchard has five rows”. Upload it in Knowledge, then search for “orchard”.',
    'The result names your document and shows the matching excerpt. Check the source before relying on the answer.'],
  ['agents', 'Check a tool permission',
    'In Agents, ask “Count the words in hello local model” without granting a tool. Repeat after granting the statistics tool.',
    'The first request must leave the tool unused. On the second run, inspect the tool result for a count of three.'],
  ['travel', 'Save a two-day itinerary',
    'Open Travel, enter Berlin and choose two days. Generate a plan, save it and reopen the itinerary.',
    'The saved plan shows its first revision. Confirm prices and availability separately before booking.'],
  ['settings', 'Change the interface language',
    'Select your initials to open the account menu and switch between English and German. In Chat, inspect the labels and inference badge.',
    'Interface labels change while the configured model stays the same.'],
];

function screenshotAssets(value: unknown): Record<string, string> {
  const assets: Record<string, string> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return assets;
  for (const [id, url] of Object.entries(value)) {
    if (typeof url === 'string' && url === `/generated/screenshots/${id}.png`
        && lessons.some(([lesson]) => lesson === id)) {
      assets[id] = url;
    }
  }
  return assets;
}

export default function Tutorials() {
  const [assets, setAssets] = useState<Record<string, string>>({});
  useEffect(() => {
    const controller = new AbortController();
    fetch('/generated/screenshots.json', {signal: controller.signal})
      .then(response => response.ok ? response.json() : {})
      .then(data => setAssets(screenshotAssets(data)))
      .catch(() => { /* The text instructions work without screenshots. */ });
    return () => controller.abort();
  }, []);
  return <Layout title="Onesa AI tutorials for Chat, Knowledge, Agents and Travel"
    description="Try seven Onesa AI exercises, from signing in and saving a chat to finding a document, checking tool permissions and planning a trip.">
    <main className="portal-page">
      <h1>Try Onesa AI in seven steps</h1>
      <p>Start with the <Link to="/docs/public/quickstart">installation guide</Link> for a local workspace. Use sample data throughout. The screenshots show a development workspace.</p>
      {lessons.map(([id, title, action, result], index) =>
        <section className="step" key={id}>
          <h2>{index + 1}. {title}</h2>
          <p>{action}</p>
          <p><strong>What to check</strong> {result}</p>
          {assets[id] && <img className="tutorial-image" alt={title + ' in the development workspace'} src={assets[id]}/>}
        </section>
      )}
      <p>Compare your results with the <Link to="/docs/public/tutorials">verification steps</Link> and <Link to="/docs/public/applications">application limits</Link>. For integrations, try the <Link to="/docs/public/examples">API examples</Link>.</p>
      <Link to="/checklists">Interactive setup checklists →</Link>
    </main>
  </Layout>;
}
