import { ErrorState, LoadingState } from "@clearshade/ui";
import { useEffect } from "react";
import { Navigate, Route, Routes } from "react-router";

import { ApiError, explainError, NetworkError } from "./api/problem";
import { useConfigQuery } from "./config";
import { homeFor, navFor } from "./nav";
import { ConfigProvider } from "./providers";
import { NotFound } from "./routes/not-found";
import { Placeholder } from "./routes/placeholder";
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
  return (
    <ConfigProvider config={config.data}>
      <Routes>
        <Route path="/sign-in" element={<SignIn />} />
        <Route element={<Shell />}>
          <Route index element={<Navigate to={homeFor(roles)} replace />} />
          {navFor(roles).map((item) => (
            <Route key={item.href} path={item.href} element={<Placeholder item={item} />} />
          ))}
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </ConfigProvider>
  );
}
