import { type CSSProperties, useEffect } from "react";
import { isRouteErrorResponse, useRouteError } from "react-router";

const font =
  'system-ui,"Segoe UI",Roboto,Helvetica,Arial,sans-serif,"Apple Color Emoji","Segoe UI Emoji"';

const styles = {
  error: {
    fontFamily: font,
    height: "100vh",
    textAlign: "center",
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
  },
  desc: { display: "inline-block" },
  h1: {
    display: "inline-block",
    margin: "0 20px 0 0",
    padding: "0 23px 0 0",
    fontSize: 24,
    fontWeight: 500,
    verticalAlign: "top",
    lineHeight: "49px",
  },
  h2: { fontSize: 14, fontWeight: 400, lineHeight: "49px", margin: 0 },
} satisfies Record<string, CSSProperties>;

const pageCss =
  "body{color:#000;background:#fff;margin:0}.error-h1{border-right:1px solid rgba(0,0,0,.3)}" +
  "@media (prefers-color-scheme:dark){body{color:#fff;background:#000}.error-h1{border-right:1px solid rgba(255,255,255,.3)}}";

function useTitle(title: string) {
  useEffect(() => {
    const before = document.title;
    document.title = title;
    return () => {
      document.title = before;
    };
  }, [title]);
}

/** The not-found page: the one Next.js showed, which ApexAgent never replaced. */
export function NotFoundPage() {
  useTitle("404: This page could not be found.");
  return (
    <div style={styles.error}>
      <div>
        <style>{pageCss}</style>
        <h1 className="error-h1" style={styles.h1}>
          404
        </h1>
        <div style={styles.desc}>
          <h2 style={styles.h2}>This page could not be found.</h2>
        </div>
      </div>
    </div>
  );
}

/** What a page shows instead when it can't load, or breaks while it renders. */
export function ErrorPage() {
  const error = useRouteError();
  if (isRouteErrorResponse(error) && error.status === 404) return <NotFoundPage />;
  return <FailedPage error={error} />;
}

function FailedPage({ error }: { error: unknown }) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  return (
    <div style={styles.error}>
      <div>
        <style>{pageCss}</style>
        <h2 style={{ ...styles.h1, border: 0, margin: 0, padding: 0 }}>
          This page couldn’t load
        </h2>
        <p style={styles.h2}>Reload to try again, or go back.</p>
        <button
          onClick={() => window.location.reload()}
          style={{ ...styles.h2, cursor: "pointer", textDecoration: "underline" }}
          type="button"
        >
          Reload
        </button>
      </div>
    </div>
  );
}
