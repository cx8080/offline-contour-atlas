/* 省级行政区 + 重要地形名称标注数据（WGS84）—— v24
   按缩放分级显示：
     province: z>=4 显示省名
     basin/desert/lake/river/range/plateau: z>=6~8 放大后显示
   坐标为行政区中心 / 地貌代表点，仅用于地图标注，非测绘依据。 */
window.GEO_NAMES = [
  // ---- 省级行政区（z>=4）----
  {n:"北京",lat:40.19,lng:116.41,k:"province"},
  {n:"天津",lat:39.34,lng:117.43,k:"province"},
  {n:"河北",lat:38.51,lng:115.13,k:"province"},
  {n:"山西",lat:37.87,lng:112.55,k:"province"},
  {n:"内蒙古",lat:43.85,lng:111.75,k:"province"},
  {n:"辽宁",lat:41.80,lng:123.43,k:"province"},
  {n:"吉林",lat:43.89,lng:126.21,k:"province"},
  {n:"黑龙江",lat:47.86,lng:127.75,k:"province"},
  {n:"上海",lat:31.23,lng:121.47,k:"province"},
  {n:"江苏",lat:33.20,lng:119.55,k:"province"},
  {n:"浙江",lat:29.18,lng:120.19,k:"province"},
  {n:"安徽",lat:31.82,lng:117.23,k:"province"},
  {n:"福建",lat:26.07,lng:118.31,k:"province"},
  {n:"江西",lat:27.62,lng:115.89,k:"province"},
  {n:"山东",lat:36.40,lng:118.10,k:"province"},
  {n:"河南",lat:33.88,lng:113.49,k:"province"},
  {n:"湖北",lat:30.98,lng:112.40,k:"province"},
  {n:"湖南",lat:27.61,lng:111.70,k:"province"},
  {n:"广东",lat:23.33,lng:113.40,k:"province"},
  {n:"广西",lat:23.83,lng:108.78,k:"province"},
  {n:"海南",lat:19.20,lng:109.75,k:"province"},
  {n:"重庆",lat:30.05,lng:107.75,k:"province"},
  {n:"四川",lat:30.62,lng:102.71,k:"province"},
  {n:"贵州",lat:26.81,lng:106.71,k:"province"},
  {n:"云南",lat:24.88,lng:101.49,k:"province"},
  {n:"西藏",lat:31.47,lng:88.50,k:"province"},
  {n:"陕西",lat:35.37,lng:108.95,k:"province"},
  {n:"甘肃",lat:36.06,lng:103.83,k:"province"},
  {n:"青海",lat:36.62,lng:96.20,k:"province"},
  {n:"宁夏",lat:37.27,lng:106.28,k:"province"},
  {n:"新疆",lat:42.53,lng:85.29,k:"province"},
  {n:"台湾",lat:23.70,lng:120.96,k:"province"},
  {n:"香港",lat:22.32,lng:114.17,k:"province"},
  {n:"澳门",lat:22.19,lng:113.54,k:"province"},

  // ---- 盆地（z>=5）----
  {n:"塔里木盆地",lat:39.0,lng:83.0,k:"basin"},
  {n:"准噶尔盆地",lat:45.2,lng:87.5,k:"basin"},
  {n:"柴达木盆地",lat:37.3,lng:95.5,k:"basin"},
  {n:"四川盆地",lat:30.3,lng:105.0,k:"basin"},
  {n:"陕甘宁盆地",lat:37.5,lng:108.0,k:"basin"},
  {n:"吐鲁番盆地",lat:42.9,lng:89.5,k:"basin"},

  // ---- 沙漠（z>=5）----
  {n:"塔克拉玛干沙漠",lat:38.5,lng:82.5,k:"desert"},
  {n:"古尔班通古特沙漠",lat:45.5,lng:88.0,k:"desert"},
  {n:"巴丹吉林沙漠",lat:40.5,lng:102.5,k:"desert"},
  {n:"腾格里沙漠",lat:38.5,lng:105.2,k:"desert"},
  {n:"毛乌素沙地",lat:38.8,lng:109.2,k:"desert"},
  {n:"科尔沁沙地",lat:43.2,lng:121.0,k:"desert"},
  {n:"库布齐沙漠",lat:40.2,lng:109.8,k:"desert"},
  {n:"柴达木沙漠",lat:37.5,lng:94.5,k:"desert"},

  // ---- 高原 / 山地（z>=6）----
  {n:"青藏高原",lat:33.5,lng:88.0,k:"plateau"},
  {n:"内蒙古高原",lat:42.0,lng:112.0,k:"plateau"},
  {n:"黄土高原",lat:36.5,lng:109.5,k:"plateau"},
  {n:"云贵高原",lat:26.0,lng:104.0,k:"plateau"},
  {n:"帕米尔高原",lat:38.5,lng:74.5,k:"plateau"},
  {n:"喜马拉雅山脉",lat:28.5,lng:86.0,k:"range"},
  {n:"昆仑山脉",lat:36.0,lng:82.0,k:"range"},
  {n:"天山山脉",lat:43.0,lng:82.0,k:"range"},
  {n:"秦岭",lat:33.8,lng:108.5,k:"range"},
  {n:"大兴安岭",lat:49.5,lng:122.0,k:"range"},
  {n:"太行山脉",lat:37.5,lng:113.5,k:"range"},
  {n:"横断山脉",lat:28.0,lng:99.5,k:"range"},
  {n:"祁连山脉",lat:38.5,lng:98.5,k:"range"},
  {n:"南岭",lat:25.0,lng:112.5,k:"range"},

  // ---- 湖泊（z>=7）----
  {n:"青海湖",lat:36.98,lng:100.15,k:"lake"},
  {n:"鄱阳湖",lat:29.2,lng:116.3,k:"lake"},
  {n:"洞庭湖",lat:29.2,lng:112.5,k:"lake"},
  {n:"太湖",lat:31.2,lng:120.25,k:"lake"},
  {n:"洪泽湖",lat:33.4,lng:118.7,k:"lake"},
  {n:"纳木错",lat:30.7,lng:90.7,k:"lake"},
  {n:"色林错",lat:31.8,lng:88.8,k:"lake"},
  {n:"博斯腾湖",lat:42.0,lng:86.9,k:"lake"},
  {n:"滇池",lat:25.1,lng:102.7,k:"lake"},
  {n:"洱海",lat:25.8,lng:100.2,k:"lake"},

  // ---- 河流（z>=7，点位为河道代表点）----
  {n:"长江",lat:30.6,lng:114.3,k:"river"},
  {n:"黄河",lat:36.1,lng:110.4,k:"river"},
  {n:"珠江",lat:23.1,lng:113.3,k:"river"},
  {n:"黑龙江",lat:49.5,lng:127.0,k:"river"},
  {n:"淮河",lat:32.6,lng:117.2,k:"river"},
  {n:"雅鲁藏布江",lat:29.3,lng:88.5,k:"river"},
  {n:"塔里木河",lat:41.0,lng:84.0,k:"river"},
  {n:"松花江",lat:46.0,lng:126.0,k:"river"},
  {n:"澜沧江",lat:25.5,lng:100.5,k:"river"},
  {n:"怒江",lat:25.8,lng:98.9,k:"river"}
];

// 各类型最低显示缩放
window.GEO_NAME_MINZ = {
  province:4, basin:5, desert:5, plateau:6, range:6, lake:7, river:7
};
