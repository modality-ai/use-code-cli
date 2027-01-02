import React from "react";
import { NAMED_TUNNEL_CERT_HINT, NAMED_TUNNEL_HINT, NAMED_TUNNEL_SETUP } from "./dom-ids";

interface Props {
  hasCloudflared: boolean;
  /** INFO: `cloudflared tunnel login` has saved its certificate on this Mac. */
  hasCert: boolean;
  /** INFO: config.json has a valid namedTunnelHost; the server uses it after a restart. */
  isHostSaved: boolean;
  /** INFO: The stored namedTunnelHost, even when the running server has not adopted it yet. */
  savedHostname?: string | null;
}

const LINK = "text-accent-collaboration hover:underline";

function Command({ children }: { children: string }) {
  return <pre className="my-2 rounded-sm border border-border bg-paper p-3 font-code text-sm whitespace-pre-wrap break-all select-all">{children}</pre>;
}

/** INFO: The whole setup of a named tunnel, in order, with a mark on the steps that are done and on the next one. */
export default function NamedTunnelSetup({ hasCloudflared, hasCert, isHostSaved, savedHostname }: Props) {
  const steps: { title: string; done: boolean; id?: string; body: React.ReactNode }[] = [
    {
      title: "Install cloudflared",
      done: hasCloudflared,
      body: <Command>brew install cloudflared</Command>,
    },
    {
      title: "Add your domain to Cloudflare",
      // INFO: The server cannot see this, but signing in needs a domain.
      done: hasCert,
      body: (
        <p>
          You need a free Cloudflare account and a domain of your own. In the <a href="https://dash.cloudflare.com" target="_blank" rel="noreferrer" className={LINK}>Cloudflare dashboard</a>, add the domain and wait until its status is Active.
        </p>
      ),
    },
    {
      title: "Sign in to Cloudflare",
      done: hasCert,
      id: NAMED_TUNNEL_CERT_HINT,
      body: (
        <>
          <p>In a terminal on the Mac that runs this server, run:</p>
          <Command>cloudflared tunnel login</Command>
          <ol className="list-[lower-alpha] pl-5">
            <li>A browser opens. If it does not, open the link that the terminal shows.</li>
            <li>Sign in to Cloudflare, choose your domain and click Authorize.</li>
            <li>Wait until the terminal says that you are logged in.</li>
          </ol>
          <p className="mt-2">
            This saves the certificate <code>~/.cloudflared/cert.pem</code>. Keep it private: it can change your tunnels and DNS records. It is for the domain that you chose. To use another domain, rename that file and sign in again.
          </p>
        </>
      ),
    },
    {
      title: "Save your hostname",
      done: isHostSaved,
      id: NAMED_TUNNEL_HINT,
      body: (
        <>
          {isHostSaved && savedHostname ? (
            <p className="font-semibold">Saved hostname: <code className="text-accent-collaboration">{savedHostname}</code>. To use another one, run:</p>
          ) : (
            <p>Choose a name under your domain that nothing else uses, and put it in place of <code>app.example.com</code>:</p>
          )}
          <Command>use-code-cli config set namedTunnelHost app.example.com</Command>
          <p>
            You do not need to add a DNS record. If Cloudflare already has one for this name, delete it there first; otherwise the name keeps pointing to the old place.
          </p>
          <p className="mt-2">
            Is the command not found? In the menu of the Mac app, choose Install Command Line Tool….
          </p>
        </>
      ),
    },
    {
      title: "Restart the server",
      done: false,
      body: (
        <>
          <p>
            In the menu of the Mac app, choose Stop Server…, then Start Server. If you started the server in a terminal, stop it there and start it again.
          </p>
          <p className="mt-2">
            The server then creates the tunnel and its DNS record, and connects by itself. If it stays Idle, click Connect. A quick tunnel address stops working, so open your own hostname instead.
          </p>
        </>
      ),
    },
  ];
  const next = steps.findIndex((step) => !step.done);
  return (
    <div id={NAMED_TUNNEL_SETUP} className="text-sm">
      <p className="mb-3">A named tunnel gives this server a fixed address on your own domain. You set it up once:</p>
      <ol className="list-decimal pl-5">
        {steps.map(({ title, done, id, body }, index) => (
          <li key={title} id={id} className="mb-4" aria-current={index === next ? "step" : undefined}>
            <span className="font-semibold">{title}</span>
            {done && <span className="ml-2 text-xs text-text-muted">✓ Done</span>}
            {index === next && <span className="ml-2 text-xs text-orange">Next</span>}
            <div className="mt-1 text-text-muted">{body}</div>
          </li>
        ))}
      </ol>
    </div>
  );
}
