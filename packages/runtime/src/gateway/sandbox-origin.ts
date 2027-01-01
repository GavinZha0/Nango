// Static-only separate-origin HTTP server hosting the SEP-1865 MCP Apps double-iframe proxy.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const SANDBOX_PROXY_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  html, body, iframe { margin: 0; padding: 0; width: 100%; height: 100%; border: 0; overflow: hidden; background: transparent; }
</style>
</head>
<body>
<iframe id="app-frame" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe>
<script>
(function () {
  var frame = document.getElementById("app-frame");
  var hostOrigin = null;

  function buildCsp(csp) {
    var connect = ["'none'"];
    var resource = ["'self'", "data:", "blob:"];
    if (csp && Array.isArray(csp.connectDomains) && csp.connectDomains.length > 0) {
      connect = csp.connectDomains.filter(function (d) { return typeof d === "string" && /^https?:\\/\\//i.test(d); });
      if (connect.length === 0) connect = ["'none'"];
    }
    if (csp && Array.isArray(csp.resourceDomains) && csp.resourceDomains.length > 0) {
      var extra = csp.resourceDomains.filter(function (d) { return typeof d === "string" && /^https?:\\/\\//i.test(d); });
      resource = resource.concat(extra);
    }
    return "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' " + resource.join(" ") +
      "; img-src " + resource.join(" ") + "; font-src " + resource.join(" ") + "; connect-src " + connect.join(" ") + ";";
  }

  function injectCsp(html, csp) {
    var meta = '<meta http-equiv="Content-Security-Policy" content="' + buildCsp(csp).replace(/"/g, "&quot;") + '">';
    if (/<head[\\s>]/i.test(html)) return html.replace(/<head([^>]*)>/i, "<head$1>" + meta);
    if (/<html[\\s>]/i.test(html)) return html.replace(/<html([^>]*)>/i, "<html$1><head>" + meta + "</head>");
    return "<!doctype html><html><head><meta charset=\\"utf-8\\">" + meta + "</head><body>" + html + "</body></html>";
  }

  window.addEventListener("message", function (ev) {
    if (ev.source === window.parent) {
      if (!hostOrigin) hostOrigin = ev.origin;
      if (ev.origin !== hostOrigin) return;
      var msg = ev.data;
      if (msg && msg.nangoProxy === "load") {
        frame.srcdoc = injectCsp(String(msg.html || ""), msg.csp || null);
        return;
      }
      if (frame.contentWindow) {
        frame.contentWindow.postMessage(msg, "*");
      }
    } else if (ev.source === frame.contentWindow && hostOrigin) {
      window.parent.postMessage(ev.data, hostOrigin);
    }
  });

  window.parent.postMessage({ nangoProxy: "ready" }, "*");
})();
</script>
</body>
</html>`;

export class SandboxOriginServer {
  private server: Server | null = null;
  private boundOrigin: string | null = null;

  get origin(): string | null {
    return this.boundOrigin;
  }

  async start(port: number, host = "127.0.0.1"): Promise<string> {
    if (this.server && this.boundOrigin) return this.boundOrigin;
    const server = createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0];
      if (req.method === "GET" && urlPath === "/sandbox-proxy.html") {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
        });
        res.end(SANDBOX_PROXY_HTML);
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo;
    this.server = server;
    this.boundOrigin = `http://${host}:${addr.port}`;
    return this.boundOrigin;
  }

  async close(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.boundOrigin = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}
