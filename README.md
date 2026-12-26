# Worgent

Daily word gauntlet — five words, one day, one shot.


## Usage stats

The game records each play (rounds reached, solves, forfeits, scores, shares)
in a Cloudflare D1 database, and `/stats` shows the results. To open it, set a
secret named `STATS_KEY` on the `worgent` Worker, then sign in with any
username and that value as the password. See `worker/stats.js` for details.
