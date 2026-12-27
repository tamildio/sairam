import { ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { APP_KEY_REJECTED, clearAppKey, getAppKey, listReceipts, setAppKey } from "@/lib/airtable";

// Asks for the app key once per device; the server refuses every request without it.
export const AppKeyGate = ({ children }: { children: ReactNode }) => {
  const [unlocked, setUnlocked] = useState(() => getAppKey() !== "");
  const [key, setKey] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const lock = () => setUnlocked(false);
    window.addEventListener(APP_KEY_REJECTED, lock);
    return () => window.removeEventListener(APP_KEY_REJECTED, lock);
  }, []);

  if (unlocked) return <>{children}</>;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setChecking(true);
    setError("");
    setAppKey(key.trim());
    try {
      await listReceipts({ latest: 1 });
      setUnlocked(true);
    } catch (err) {
      clearAppKey();
      setError(err instanceof Error ? err.message : "Could not check the key");
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center p-4 bg-background">
      <Card className="p-6 w-full max-w-sm">
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="appKey">App key</Label>
            <Input
              id="appKey"
              type="password"
              autoComplete="current-password"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              aria-describedby="appKeyHelp"
              required
              autoFocus
            />
            <p id="appKeyHelp" className="text-sm text-muted-foreground">
              Needed once on each phone or computer. It is the APP_KEY saved in Netlify.
            </p>
          </div>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <Button type="submit" className="w-full" disabled={checking}>
            {checking ? "Checking..." : "Open"}
          </Button>
        </form>
      </Card>
    </div>
  );
};
