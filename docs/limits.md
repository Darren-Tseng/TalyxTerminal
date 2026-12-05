# Data and limitations

TalyxTerminal fetches market data directly from each source, on your own computer. Nothing passes through our servers, and data fetched once is stored locally and read from there afterwards. This page lists what that means in practice: what the free sources cover, where they stop, and how to get more when you need it.

## Terms of use

Data belongs to its sources, and each source sets its own terms. A few examples:

- **Binance** publishes its historical data files (data.binance.vision) under CC BY-NC-SA 4.0: non-commercial use, including academic research, open-source education and personal non-production backtesting.
- **OKX** data, from both its API and its history files (`static.okx.com`), is for your own personal, non-commercial trading and account management under the OKX API Agreement. It may not be resold, redistributed or shown to third parties.
- **Bitget** has no documented download files; TalyxTerminal uses its API only.
- **Fugle** provides Taiwan stock data under its market-data terms: one account per person, no reselling or passing the data to third parties, and no derived indices or products built from it. The data is reference material rather than trading advice, TWSE and TPEx rules apply, and you enter your own API key (see Taiwan stocks below).

TalyxTerminal never redistributes or hosts data: every request goes from your computer to the source.

## Crypto

Exchange data comes from the official APIs and history files: minute bars, funding rates, open interest, long/short ratios and taker volume, with full history where the exchange provides it.

- **History depth differs by exchange.** Some exchanges serve minute bars for only the last few days through their API, and OKX keeps about five days of open-interest history. Where neither the API nor the files cover a period (such as Gate spot 1-minute bars after 2024-04 outside API depth), that period is empty in charts and backtests.
- **Some regions are blocked.** A few exchanges refuse connections from some regions (Bybit, for example, returns 403 in some places); data from that exchange is then unavailable.

## Stocks

**US stocks and ETFs.** Nasdaq’s free list shows stocks listed today. If you use it to pick stocks for a past period, you miss companies that have since delisted. A paid Sharadar key adds delisted US stocks when Sharadar has both a listing (TICKERS) and daily prices (SEP). TALYX uses the day after the last recorded price as an estimate of the delisting date. Free ETF directories list currently traded ETFs only and do not include delisted ETF history (US delisted ETFs belong to Sharadar's separate SFP product).

**China A shares.** Baostock’s free data includes delisted stocks. Its weekly lists show which stocks belonged to the CSI 300, CSI 500 and SSE 50 at the time. Paid Tushare data gives each stock’s weight in the index once a month. Backtests use those weights from the date on each list. Until Tushare reports a new member’s weight, it stays blank. Baostock's directory and daily bars exclude the Beijing Stock Exchange (`.BJ`); `.BJ` listings come from BSE/Eastmoney and daily bars from Sina or Tushare. Sina and Baostock match 100% on closes and volumes across shared trading days from 2005 onward, while early unadjusted daily figures prior to 2000-08 can differ.

**Taiwan stocks.** Fugle serves the listings and the daily and minute bars of TWSE and TPEx stocks, funds and indices, plus their quotes. You enter your own Fugle API key in Market's settings; the platform's secret service stores it, and it never reaches a file, a log or an error message. Daily bars start in 2010 for listed stocks and in 2015 for indices; minute bars start in May 2023 for stocks, funds and indices alike, and today's minutes come from the intraday endpoint, so a minute appears once it has closed. Daily bars are final by 16:30 Taipei time, three hours after the 13:30 close. Codes carry their exchange (2330.TW on TWSE, 8069.TWO on TPEx), because the two boards share the four-digit number space. **Taiwan prices are raw:** Fugle's corporate actions (dividends, capital changes) are not fetched yet, so Market does not label a Taiwan series as split-adjusted; a read that asks for an adjustment is refused until that source lands, rather than answered with unadjusted prices.

**Industry history.** For China A shares, TALYX reads the CSRC industry classification from Baostock every quarter. A backtest uses the latest classification available on the date it is testing, so a change can take up to a quarter to appear. For US and Hong Kong stocks, TALYX uses today’s industry throughout the backtest.

**Hong Kong order sizes.** Each stock has a board lot, the number of shares in one standard order. TALYX uses the latest HKEX list for every date in a backtest. It does not model past changes in lot size, odd-lot market prices, or per-order stamp duty rounding.

A few details affect how to read a stock backtest.

- **When prices stop.** If a stock’s price history ends during a backtest, the backtest closes the position at the last recorded close. After a delisting or takeover, the amount an investor actually received may have been different.
- **Price screens.** Adjusted prices use the latest price as their reference. To find stocks that actually traded below $5 on a past date, use raw prices.
- **Short selling.** Free data does not tell you which stocks you could borrow on a given day. The backtest assumes you can borrow any stock you short.

Stock price coverage also varies by source.

- **Hong Kong hourly bars** go back about 60 days. Yahoo's 60-minute bars do not line up with HKEX sessions, so hourly bars are built from 15-minute bars, which Yahoo keeps for about 60 days.
- **Databento US equities and usage-based billing.** XNAS.ITCH covers Nasdaq trades and EQUS.MINI aggregates its participating exchanges and ATSs from March 28, 2023. EQUS.SUMMARY provides daily bars with extended-hours volume. Hourly bars follow trading sessions. On usage-based (pay-as-you-go) Databento accounts without historical subscription coverage, viewing, panning and zooming charts never trigger paid historical requests; uncovered segments stay empty until explicitly downloaded from Market → Get data after reviewing the estimated cost.
- **Intraday stock data** carries the source's publication delay.
- **Fugle rate limits.** Every Fugle plan allows 60 requests a minute on the historical endpoint, and the free plan 60 a minute on the intraday endpoints (paid plans allow up to 2,000). TalyxTerminal starts at 60, and keeps 60 unless your plan's higher intraday allowance is worth it: Market paces the whole source with one gate, so a higher value sends the historical reads past the limit their plan has on every tier and the resulting 429 closes the gate for quotes and intraday too.
- **Fugle volume units.** Stocks' and funds' minute bars report volume in lots of 1,000 shares while daily bars report shares, so TalyxTerminal converts minute volume to shares and a series stays one unit. An index's minute volume is traded amount in TWD instead, and is kept as reported. The 13:30 closing auction arrives as its own row and is folded into the last bar.
- **Not served by Fugle:** warrants, the emerging market (興櫃), the innovation board (創新板, TIB) and odd lots. Those instruments stay unavailable until a source covers them.

## MT5 broker CFDs

- **History depth.** Available bar and tick depth for MT5 broker symbols is limited by broker server retention and the `MaxBars` setting in the local MT5 terminal. TalyxTerminal reads `MaxBars` without modifying it and surfaces a note on the Sources page when it is not set to unlimited.

## Fetching, real time and microstructure

- **The first fetch takes time.** Data not yet on your machine is fetched page by page, within each source's page size and rate limits. After that it is read locally.
- **Real-time quotas.** Instruments beyond a source's free real-time quota are shown as delayed.
- **Limited or unavailable microstructure data.** Hong Kong equities do not provide Volume Footprint or Liquidity Heatmap in v0.3.0 (China A shares also do not provide Liquidity Heatmap). Aside from Gate's free full-depth order-book history, free historical order-book data comes from manually starting 1-minute live recording in Market (or connecting a paid source such as Tardis or Databento). Liquidation records and option implied-volatility / Greeks series still have no free source, so indicators that need them are not available yet.

## Other

- **Indicators are Python.** Indicators run as Python scripts on PyneCore. They follow Pine's semantics but are not the Pine language, so TradingView Pine scripts cannot be pasted in and run.
- **Charts per workspace.** A workspace holds at most eight charts.
- **Windows x64 only** for now.
