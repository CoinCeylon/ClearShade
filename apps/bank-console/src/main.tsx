import "./no-eval";

import { setNonce } from "get-nonce";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";

import { App } from "./app";
import { makeQueryClient, Providers } from "./providers";
import "./styles.css";

// Dialogs lock page scrolling by adding a <style> element. The node's Content-Security-Policy
// accepts one only if it carries the nonce the node wrote into this page, so the library that adds
// the element is told that nonce here.
const nonce = document.querySelector<HTMLMetaElement>('meta[property="csp-nonce"]')?.nonce;
if (nonce) setNonce(nonce);

const client = makeQueryClient();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Providers client={client}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </Providers>
  </StrictMode>,
);
