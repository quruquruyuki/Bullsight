// 売買エンジンは、公開ページと同じ engine.js を GitHub のコミット固定で読み込む（中身が必ず一致する）
// エンジンを更新したら、コミットを push してから下の番号を新しいコミットに書きかえて関数をデプロイする
export * from "https://cdn.jsdelivr.net/gh/quruquruyuki/stock-trader@7cb037560d6837dfcb45d8f32112a47c0f24f29c/engine.js";
