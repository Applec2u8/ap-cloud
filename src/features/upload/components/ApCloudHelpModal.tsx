import React, { useState } from 'react';
import { FileText, X, Copy, Check } from 'lucide-react';

export const ApCloudHelpModal: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const [copiedName, setCopiedName] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  const jsonCode = `{
  "ignore": [
    "*.log",
    "*.env",
    "coverage/",
    "build/",
    "dist/",
    ".cache/",
    "*.test.ts",
    "__tests__/",
    ".gitignore",
    ".git/",
    "src/__pycache__/",
    ".venv/",
    "node_modules/",
    ".next/",
    ".svelte-kit/",
    "target/",
    "installer_output"
  ]
}`;

  const copyName = () => {
    navigator.clipboard.writeText('ap-cloud.json');
    setCopiedName(true);
    setTimeout(() => setCopiedName(false), 2000);
  };

  const copyCode = () => {
    navigator.clipboard.writeText(jsonCode);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 2000);
  };

  return (
    <div
      className="ap-backdrop-in fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="ap-modal-in relative w-full max-w-lg rounded-2xl border border-border/60 bg-card shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-border/60 bg-muted/40">
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-blue-400" />
            <span className="font-semibold text-sm">ap-cloud.json — Configuration Guide</span>
          </div>
          <button onClick={onClose} className="rounded-md p-1.5 hover:bg-muted transition-colors">
            <X className="h-4 w-4 text-muted-foreground" />
          </button>
        </div>

        <div className="p-5 flex flex-col gap-4 max-h-[70vh] overflow-y-auto">
          <p className="text-sm text-muted-foreground leading-relaxed flex items-center flex-wrap gap-1.5">
            Place an
            <span className="inline-flex items-center gap-1 bg-muted px-2 py-0.5 rounded font-mono text-xs text-foreground border border-border/40">
              ap-cloud.json
              <button
                onClick={copyName}
                className="ml-1 text-muted-foreground hover:text-foreground transition-colors"
                title="Copy filename"
              >
                {copiedName ? <Check className="h-3 w-3 text-green-400" /> : <Copy className="h-3 w-3" />}
              </button>
            </span>
            file in the <strong className="text-foreground">root</strong> of your project to customize upload behavior.
          </p>

          <div>
            <div className="flex items-center justify-between mb-2">
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Full Example</p>
              <button
                onClick={copyCode}
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors bg-muted/50 hover:bg-muted px-2 py-1 rounded-md border border-border/40"
              >
                {copiedCode ? (
                  <>
                    <Check className="h-3 w-3 text-green-400" /> Copied
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" /> Copy JSON
                  </>
                )}
              </button>
            </div>
            <pre className="rounded-lg bg-[#0d1117] border border-white/8 p-4 text-xs text-[#7ee787] font-mono overflow-x-auto">
              {jsonCode}
            </pre>
          </div>

          <div className="rounded-lg border border-border/40 bg-muted/20 p-4 flex flex-col gap-2">
            <p className="text-xs font-semibold text-foreground">Supported Pattern Types</p>
            <ul className="text-xs text-muted-foreground space-y-1.5">
              <li>
                <code className="bg-muted px-1 rounded text-foreground">*.log</code> — All files with a specific extension
              </li>
              <li>
                <code className="bg-muted px-1 rounded text-foreground">build/</code> — An entire directory by name
              </li>
              <li>
                <code className="bg-muted px-1 rounded text-foreground">.env</code> — A specific file in any directory
              </li>
              <li>
                <code className="bg-muted px-1 rounded text-foreground">src/**/*.test.ts</code> — Glob patterns
              </li>
            </ul>
          </div>

          <div className="rounded-lg border border-yellow-500/20 bg-yellow-500/5 p-3 text-xs text-muted-foreground">
            <strong className="text-yellow-400">Always excluded by default:</strong>{' '}
            <code className="text-foreground">node_modules</code>, <code className="text-foreground">dist</code>,{' '}
            <code className="text-foreground">.git</code>, <code className="text-foreground">.next</code>
            — even without an <code className="text-foreground">ap-cloud.json</code>.
          </div>
        </div>
      </div>
    </div>
  );
};
