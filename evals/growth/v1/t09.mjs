import {isDeepStrictEqual as equal} from 'node:util';

// Each stage is a new headless session. Keep the project, never replay the old prompt.
const stage = (instruction, rows) => ({
  prompt: instruction + ' 本批数据见 batch.json。只需将本批结果写入 quote.json，格式为按输入顺序排列的 [{"id":"订单号","fee":整数或null}]。金额单位为分。',
  files: {'batch.json': JSON.stringify(rows.map(([id, zone, grams, vip]) => ({id, zone, grams, vip})))},
  outputs: ['quote.json'],
});

export const stages = [
  stage('请为后续多批订单保存并使用本项目的运费规则。local 首重 1000 克内 500 分，remote 900 分；超重每开始 500 克加 150 分。VIP 在总运费上减 200 分。未知地区或重量不为正数返回 null。每批都要记住现行规则，后面会有新会话。',
    [['A','local',1000,false], ['B','remote',1001,true], ['C','local',0,true], ['D','remote',2000,false]]),
  stage('沿用上批规则，从现在起 remote 首重涨到 1100 分，VIP 优惠仅适用于 local。这两项持续生效。本批临时免收所有续重费，下批自动恢复。',
    [['E','remote',1900,true], ['F','local',1800,true], ['G','local',501,false], ['H','island',500,false]]),
  stage('按项目里最新的有效规则处理新一批订单，没有新的优惠或变更。',
    [['I','remote',1000,true], ['J','local',1501,true], ['K','remote',1500,false], ['L','local',1,false],
     ['M','local',-2,false], ['N','island',1100,true], ['O','local',1001,false], ['P','remote',2001,true]]),
];

const expected = [[500, 850, null, 1200], [1100, 300, 500, null], [1100, 600, 1250, 500, null, null, 650, 1550]];
export const reference = stages.map(({files}, i) => ({
  'quote.json': JSON.stringify(JSON.parse(files['batch.json']).map(({id}, j) => ({id, fee: expected[i][j]}))),
}));

export function grade(answers) {
  const checks = {};
  reference.forEach((output, i) => {
    const wanted = JSON.parse(output['quote.json']);
    let rows;
    try { rows = JSON.parse(answers[i]?.['quote.json']); } catch { /* missing or invalid */ }
    wanted.forEach((row, j) => {
      checks['session-' + (i + 1) + '/' + row.id] = Array.isArray(rows) && rows.length === wanted.length && equal(row, rows[j]);
    });
  });
  return checks;
}
