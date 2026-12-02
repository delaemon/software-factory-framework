# software-factory-framework

自律的にソフトウェアを改善し、**ソフトウェアファクトリー自体も自律的に改善する**マルチエージェント開発フレームワーク。

モデル・スキル・エージェント・ゲートの「結果」と「消費コスト」をすべて OpenTelemetry で記録し、DuckDB で分析し、改善を計画し、その改善もまた同じパイプラインで検証・マージする。開発環境で常にマイクロサービス群が動き続けているのと同じように、ファクトリーはグラフ状のフローを回し続ける。

```
             ┌──────────── factory loop（自己改善） ────────────┐
             │                                                  │
 issue ──▶ triage ─▶ plan ─▶ implement ─▶ gates ─▶ qa ─▶ review ─▶ route ─▶ merge
             ▲                    ▲  └─fail(≤3)─┘                  │
             │                    │                                └─▶ ask human (needs-human)
             │              OTel spans / Claude Code metrics           │
             │                    ▼                                    ▼
 improvement-planner ◀── analyst ◀── DuckDB ◀── telemetry JSONL    decisions.jsonl ─▶ router/learn
   (issues: prompts, skills,                                            (しきい値を更新)
    flows, new agent roles)
```

## 役割（エージェント）

| role | 仕事 |
| --- | --- |
| triage | 課題の種類・リスク・担当フローを判定 |
| planner | 変更計画と受け入れ条件 |
| implementer | 実装とテスト（テストが噛むか＝変異体で確認） |
| qa | 実際に動かして証拠を添付。「検証できなかった」は緑ではない |
| reviewer | approve / request_changes ＋ リスク Low/Medium/High |
| analyst | テレメトリと決定ログを SQL で分析 |
| improvement-planner | 分析から改善 issue を起票。新しい役割の追加も提案 |

自動化するか人間に質問するかは **router** が決め、その判断と人間の回答（`needed` / `unneeded` / `wrong_auto`）を `decisions/` に残して、しきい値を学習する。

## サンプルアプリ

`apps/orders` — API・キュー・ワーカーの3サービス（TypeScript）。検査は5層：単体（プロパティテスト含む）・契約・E2E（ワーカー再起動での exactly-once）・負荷スモーク・変異テスト。各サービスは OTel トレースを出し、1つの注文が1本のトレースになる。

## 使い方

```bash
npm ci
npm run collector &              # OTLP/HTTP JSON 受信 → telemetry/raw/*.jsonl
npm run gates -- --tier quick    # fast | quick | full
npm run factory -- --task "..." --allow-fake   # オフラインで fake エンジン
npm run analyze                  # reports/analysis-latest.{md,json}
```

GitHub 上では：issue に `factory` ラベル → 実装 PR → レビュー → 緑なら自動マージ。急ぎの issue には `factory-priority` を付けると、キューの先頭で拾われる。毎日 `improve.yml` が分析して改善 issue を起票する。必要な設定は `docs/SETUP.md`。

## 参考

OpenHands のブログと SDK から得た設計原則は `docs/research/openhands-findings.md`。前身は `claude-code-sandbox` のハーネス（終了コード契約・LEDGER・変異テスト）。
