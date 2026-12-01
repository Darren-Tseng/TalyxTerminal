# Recorded Fugle answers

These files hold Fugle market data API (v1.0) answers in the format the tests replay through
ReplayEgress. They were written from the official documentation at
https://developer.fugle.tw/llms.txt (every page there has a plain-text .md twin) and the API
reference's own examples, using dates whose exchange sessions the bundled XTAI calendar holds
(2024-06-03..2024-06-21, 2024-06-28, 2024-07-01). No account key was available when they were
written, so the values are the documented layouts with plausible values for those dates, not a
capture of a live response; a recording made with a real key would replace the bodies and change
nothing else.

- tickers.json: GET /intraday/tickers for the four queries the source makes (EQUITY on TSE, EQUITY
  on OTC, INDEX on TWSE, INDEX on TPEx). TALYX's replay matches one answer per URL path, so the
  tests hand these four answers to the egress by their query parameters.
- candles-2330-daily.json: GET /historical/candles/2330 with timeframe=D for the 14 sessions of
  2024-06-03..2024-06-21 (volume in shares, as documented for daily bars).
- candles-2412-1m.json: GET /historical/candles/2412 with timeframe=1 for 2024-06-28, sparse rows
  (Fugle emits no bar for a minute without a trade) and the closing auction as its 13:30 row.
- intraday-2412.json: GET /intraday/candles/2412 for 2024-07-01, including the forming 10:00
  minute as the service sends it.
- quote-2330.json: GET /intraday/quote/2330 with the values of the reference page's example
  (2023-05-29; 2330 at 568 TWD).

No key appears in any file.
