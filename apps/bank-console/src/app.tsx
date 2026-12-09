import { ErrorState, LoadingState } from "@clearshade/ui";
import { useEffect, type ReactNode } from "react";
import { Navigate, Route, Routes } from "react-router";

import { ApiError, explainError, NetworkError } from "./api/problem";
import { useConfigQuery } from "./config";
import { homeFor, navFor, type NavHref } from "./nav";
import { ConfigProvider } from "./providers";
import { Alerts } from "./routes/alerts";
import { CheckShipment } from "./routes/check";
import { Claims } from "./routes/claims";
import { Inbox } from "./routes/inbox";
import { Listings } from "./routes/listings";
import { LoanPage } from "./routes/loan";
import { NotFound } from "./routes/not-found";
import { Portfolio } from "./routes/portfolio";
import { Releases } from "./routes/releases";
import { RequestPage } from "./routes/request";
import { Shell } from "./routes/shell";
import { SignIn } from "./routes/sign-in";

/*
 * The console, once its node has said which bank it belongs to. Nothing is drawn before that: the
 * name and the colour on the sign-in page are how an officer sees whose console this is.
 */
export function App() {
  const config = useConfigQuery();
  const theme = config.data?.theme;

  useEffect(() => {
    // One of three names, checked against the list in src/config.ts. Never a colour from the node.
    if (theme) document.documentElement.dataset.theme = theme;
  }, [theme]);

  if (config.isError) {
    const reached = config.error instanceof ApiError || config.error instanceof NetworkError;
    const { message, requestId } = reached
      ? explainError(config.error)
      : {
          message:
            "Your bank node described itself in a way this console does not accept, so the console has not started. Ask whoever runs the node to check its configuration.",
          requestId: undefined,
        };
    return (
      <main className="mx-auto grid min-h-dvh max-w-2xl content-center p-6">
        <ErrorState
          title="The console could not start"
          message={message}
          requestId={requestId}
          onRetry={() => void config.refetch()}
        />
      </main>
    );
  }

  if (!config.data) {
    return (
      <main className="grid min-h-dvh place-items-center p-6">
        <LoadingState label="Starting the console" />
      </main>
    );
  }

  const { roles } = config.data;
  const menu = navFor(roles);
  // One screen for each page of the menu. The type refuses a page without one.
  const screens: Record<NavHref, ReactNode> = {
    "/inbox": <Inbox />,
    "/check": <CheckShipment />,
    "/portfolio": <Portfolio />,
    "/listings": <Listings />,
    "/releases": <Releases />,
    "/claims": <Claims />,
    "/alerts": <Alerts />,
  };
  const has = (href: string) => menu.some((item) => item.href === href);
  return (
    <ConfigProvider config={config.data}>
      <Routes>
        <Route path="/sign-in" element={<SignIn />} />
        <Route element={<Shell />}>
          <Route index element={<Navigate to={homeFor(roles)} replace />} />
          {menu.map((item) => (
            <Route key={item.href} path={item.href} element={screens[item.href]} />
          ))}
          {has("/inbox") ? <Route path="/inbox/:id" element={<RequestPage />} /> : null}
          {has("/portfolio") ? <Route path="/portfolio/:loanId" element={<LoanPage />} /> : null}
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </ConfigProvider>
  );
}
