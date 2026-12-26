# Worgent tests

These run on GitHub for every pull request. To run them yourself (Node 22.19
or newer), from this folder:

```
npm install
npx playwright install chromium
npm test
```

They live in their own folder, with their own `package.json`, so they don't
affect what Cloudflare builds and deploys.
