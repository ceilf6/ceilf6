export interface FeishuIconItem {
  readonly k: string;
  readonly d: string;
}

export interface FeishuIconGroup {
  readonly name: string;
  readonly images: readonly FeishuIconItem[];
}

const SELF_HOSTED_GIF_KEYS = new Set<string>([
  "img_v3_02e1_46ba1ab9-fb2e-4b75-b532-35cc563cc00g",
  "img_v3_02e1_a47792a1-c103-4af3-96d1-8439b749512g",
  "img_v3_02e1_af7c8990-8bc8-43f5-ab3e-da5e8d109d5g",
  "img_v3_02e1_b9a7a849-9b42-4180-80de-52ec7e0ef83g",
]);

let cachedHostedKeys: Set<string> | null = null;

function getSelfHostedIconKeys(): Set<string> {
  if (!cachedHostedKeys) {
    cachedHostedKeys = new Set<string>();
    for (const group of FEISHU_ICON_GROUPS) {
      for (const item of group.images) {
        cachedHostedKeys.add(item.k);
      }
    }
  }
  return cachedHostedKeys;
}

export function buildFeishuIconUrl(iconKey: string): string {
  if (getSelfHostedIconKeys().has(iconKey)) {
    const ext = SELF_HOSTED_GIF_KEYS.has(iconKey) ? "gif" : "png";
    return `/tokensig-icons/${encodeURIComponent(iconKey)}.${ext}`;
  }
  return `https://open.feishu.cn/open-apis/block-kit/image/${encodeURIComponent(iconKey)}`;
}

export const FEISHU_ICON_GROUPS: readonly FeishuIconGroup[] = [
  {
    "name": "本月热门",
    "images": [
      {
        "k": "img_v3_02e1_cf42a888-b257-4f5a-9ad7-22317623e75g",
        "d": "TOP 1"
      },
      {
        "k": "img_v3_02e1_f129b7a1-e4fd-4f63-ab24-0454b0a3ebag",
        "d": "TOP 2"
      },
      {
        "k": "img_v3_02e1_46ba1ab9-fb2e-4b75-b532-35cc563cc00g",
        "d": "TOP 3"
      },
      {
        "k": "img_v3_02e1_7372a365-08f3-4b3e-9d85-db441c01484g",
        "d": "No.4"
      },
      {
        "k": "img_v3_02e1_3afb4d63-539b-4c04-995c-f7abfdd9634g",
        "d": "No.5"
      },
      {
        "k": "img_v3_02e1_e18e688e-8881-4071-893a-29247ba3c38g",
        "d": "No.6"
      },
      {
        "k": "img_v3_02e1_a47792a1-c103-4af3-96d1-8439b749512g",
        "d": "No.7"
      },
      {
        "k": "img_v3_02e1_f4c2952b-c54e-48b9-9e5d-3f9d481a49ag",
        "d": "No.8"
      },
      {
        "k": "img_v3_02e1_af7c8990-8bc8-43f5-ab3e-da5e8d109d5g",
        "d": "No.9"
      },
      {
        "k": "img_v3_02e1_68526478-bd5a-4662-8fa2-ddd7db4e7b9g",
        "d": "No.10"
      },
      {
        "k": "img_v3_02e1_3a5da640-27f8-4051-8489-6559ed937b0g",
        "d": "No.11"
      },
      {
        "k": "img_v3_02e1_6f50c4f0-c0c0-4306-89b6-ebb01b406b1g",
        "d": "No.12"
      },
      {
        "k": "img_v3_02e1_66336835-1465-49b5-97c1-d38b3388e77g",
        "d": "No.13"
      },
      {
        "k": "img_v3_02e1_ac4123e5-b1de-4c97-a4e9-8f29d54727cg",
        "d": "No.14"
      },
      {
        "k": "img_v3_02e1_b9a7a849-9b42-4180-80de-52ec7e0ef83g",
        "d": "No.15"
      },
      {
        "k": "img_v3_02e1_add9b142-03ae-440f-8c28-e22a3c194a1g",
        "d": "No.16"
      },
      {
        "k": "img_v3_02e1_e2f822e6-de5a-4ebc-b5fe-4e64d70213eg",
        "d": "TOP 1"
      },
      {
        "k": "img_v3_02e1_3d5a0bd3-c622-4c1b-b16b-ac9db68258cg",
        "d": "TOP 2"
      },
      {
        "k": "img_v3_02e1_eba843ba-adb8-409a-9ff2-2fa2b250a40g",
        "d": "TOP 3"
      },
      {
        "k": "img_v3_02e1_e97e6c9d-7307-491f-9566-2741694aa34g",
        "d": "TOP 4"
      },
      {
        "k": "img_v3_02e1_83c96b0e-4162-491f-b254-6a19e8c9286g",
        "d": "TOP 5"
      }
    ]
  },
  {
    "name": "奥特曼专区",
    "images": [
      {
        "k": "img_v3_02e1_e97e6c9d-7307-491f-9566-2741694aa34g",
        "d": "迪迦奥特曼"
      },
      {
        "k": "img_v3_02e1_b2c38661-c523-409d-b41e-bbf47938d9bg",
        "d": "迪迦奥特曼2"
      },
      {
        "k": "img_v3_02e1_61b5684d-97f4-40ae-a5c6-73e040913bdg",
        "d": "赛罗奥特曼"
      }
    ]
  },
  {
    "name": "飞书表情",
    "images": [
      {
        "k": "img_v3_02e1_177a571e-2512-4813-bc20-89bd75121e9g",
        "d": "2023_v4 2023"
      },
      {
        "k": "img_v3_02e1_16dd76e9-d158-4ac0-903a-fa51722a8c7g",
        "d": "2024_v1 2024"
      },
      {
        "k": "img_v3_02e1_e1dcc25e-8cb9-445e-84b3-fb4c5e029bfg",
        "d": "alarm 闹钟"
      },
      {
        "k": "img_v3_02e1_ece3ae74-5802-43e0-8edf-cdf6feac388g",
        "d": "angry 发怒"
      },
      {
        "k": "img_v3_02e1_81433396-a73b-4444-b51c-95329790bfdg",
        "d": "applaud_v2 鼓掌"
      },
      {
        "k": "img_v3_02e1_24a601e7-b980-4b69-876f-b09ed14ae6eg",
        "d": "attention 来看我"
      },
      {
        "k": "img_v3_02e1_b37d1d07-1180-4150-a707-592ec7ac5deg",
        "d": "awesome 666"
      },
      {
        "k": "img_v3_02e1_0655823f-0aa2-4a68-87e4-a76f723d610g",
        "d": "awesomen_v2 牛"
      },
      {
        "k": "img_v3_02e1_297042ab-8646-4806-95c4-27e99549f55g",
        "d": "basketball_v3 篮球"
      },
      {
        "k": "img_v3_02e1_cd889bc6-ebe6-451d-bd6e-df8f289042eg",
        "d": "beamingface_v1 笑容满面"
      },
      {
        "k": "img_v3_02e1_608a0a6c-63f2-4ab5-9d19-2bb59aeb1e4g",
        "d": "bear 啊？"
      },
      {
        "k": "img_v3_02e1_f26751e5-a8e4-4313-831c-ee5de66e998g",
        "d": "beer 啤酒"
      },
      {
        "k": "img_v3_02e1_673e6bbd-57a3-45dd-a504-f9a9bf14988g",
        "d": "bepatientandthinklongterm 谋远大有耐心"
      },
      {
        "k": "img_v3_02e1_becc976f-982e-4131-a3f5-b86b7bef75cg",
        "d": "bereliableandtakeownership 有担当可信赖"
      },
      {
        "k": "img_v3_02e1_07f96c58-5b05-4d7a-ac40-1b73a0032a8g",
        "d": "betrayed 背叛"
      },
      {
        "k": "img_v3_02e1_c4bd97e9-ef8f-471c-ad8f-c62a0335f2fg",
        "d": "bigkiss 如花"
      },
      {
        "k": "img_v3_02e1_ebd6a781-329e-434d-8875-41f69172fb7g",
        "d": "blackface 新月脸"
      },
      {
        "k": "img_v3_02e1_2f7f3a9f-b94d-497d-81be-0c4af01c95eg",
        "d": "blubber 快哭了"
      },
      {
        "k": "img_v3_02e1_d3fd4c96-e1b1-46a4-bc17-9845e82c1b3g",
        "d": "blush 脸红"
      },
      {
        "k": "img_v3_02e1_929dbd49-66fc-4d74-8fa1-36c56e2c58dg",
        "d": "bomb 炸弹"
      },
      {
        "k": "img_v3_02e1_eb12d278-887a-4456-93f1-46044d79243g",
        "d": "bubbletea 奶茶"
      },
      {
        "k": "img_v3_02e1_19f729af-a01e-4dd0-aaf6-e7fa3aa996dg",
        "d": "bull 公牛"
      },
      {
        "k": "img_v3_02e1_63c823f6-17e2-482b-9684-46131954ca2g",
        "d": "cake_v2 蛋糕"
      },
      {
        "k": "img_v3_02e1_24a29c7c-1034-4377-9ef2-31194fb34dcg",
        "d": "calf 小牛"
      },
      {
        "k": "img_v3_02e1_3956d451-eb75-432c-b884-e0f477c7a4eg",
        "d": "candiedhaws 冰糖葫芦"
      },
      {
        "k": "img_v3_02e1_1bba0134-e67c-4a89-ae77-2b86d081988g",
        "d": "checkmark 勾号"
      },
      {
        "k": "img_v3_02e1_a3bd04ce-1cf7-4e26-afb9-2585377610ag",
        "d": "chuckle 偷笑"
      },
      {
        "k": "img_v3_02e1_516d9ebd-c94e-466a-b755-bb4e0d19a19g",
        "d": "clap 欢呼"
      },
      {
        "k": "img_v3_02e1_6405597e-f10c-4fc5-8eb9-e38adc56765g",
        "d": "cleaver_v3 刀"
      },
      {
        "k": "img_v3_02e1_bdf8688a-6edb-49d2-8ab3-bf1b47f05feg",
        "d": "click_v2 点击"
      },
      {
        "k": "img_v3_02e1_aa56e7bb-46ad-4fa5-b114-e9d19e2b4bbg",
        "d": "clownface_v1 小丑脸"
      },
      {
        "k": "img_v3_02e1_ce7f2a58-d292-4e51-acda-e9f4d859936g",
        "d": "coffee_v2 咖啡"
      },
      {
        "k": "img_v3_02e1_d50e70f5-5c92-40c0-bf5b-f1a83321053g",
        "d": "coldsweat_v1 冷汗"
      },
      {
        "k": "img_v3_02e1_ac705456-5692-490e-97a5-6c106f8bc4dg",
        "d": "comfort 摸头"
      },
      {
        "k": "img_v3_02e1_790cdd1a-6069-4576-ac59-69dea0b1ebfg",
        "d": "crazy 抓狂"
      },
      {
        "k": "img_v3_02e1_91388f92-89bd-4430-ab03-fe249a56a67g",
        "d": "crossmark 叉号"
      },
      {
        "k": "img_v3_02e1_7ad99d3f-af55-44e9-bf79-c8f96d2049bg",
        "d": "cry 泣不成声"
      },
      {
        "k": "img_v3_02e1_ac3aab5b-a105-4277-bf78-3cbdbaa6376g",
        "d": "cucumber_v3 胡瓜"
      },
      {
        "k": "img_v3_02e1_2f9fdab9-4b7d-4ee5-995d-8781ce8a6acg",
        "d": "customersuccess_v2 成就客户"
      },
      {
        "k": "img_v3_02e1_0e197763-886d-4d61-b970-fecfd7ad24dg",
        "d": "darkapplaud_v2 鼓掌"
      },
      {
        "k": "img_v3_02e1_7fdd1c74-55e3-4bb1-90aa-119f195578dg",
        "d": "darkclick_v2 点击"
      },
      {
        "k": "img_v3_02e1_c97f3e4d-f18a-4b8d-b4cd-95a827427a6g",
        "d": "darkfighton_v2 加油"
      },
      {
        "k": "img_v3_02e1_c429978e-61a3-4fb1-85ce-ccf35e0873ag",
        "d": "darkfingerheart_v2 比心"
      },
      {
        "k": "img_v3_02e1_fe630d69-5fc8-4d08-b8bc-089b5de4443g",
        "d": "darkfistbump_v2 碰拳"
      },
      {
        "k": "img_v3_02e1_7ec57fa8-ebde-4549-9efc-cb76030c21eg",
        "d": "darkhighfive_v2 击掌"
      },
      {
        "k": "img_v3_02e1_3ec19e1a-6f19-4b78-a34b-795d854dde2g",
        "d": "darksalute_v2 抱拳"
      },
      {
        "k": "img_v3_02e1_932dab1c-3333-417f-8329-de4906f4730g",
        "d": "darkshake_v2 握手"
      },
      {
        "k": "img_v3_02e1_4f2f14e7-e583-47b1-9008-402181af7e5g",
        "d": "darkthanks_v2 双手合十"
      },
      {
        "k": "img_v3_02e1_c8d19145-d361-449b-92c2-916cb20ab1ag",
        "d": "darkthumbsdown_v2 踩"
      },
      {
        "k": "img_v3_02e1_75d22c74-1a50-47f3-89bc-6d5a50ebeeag",
        "d": "darkthumbsup_v2 赞"
      },
      {
        "k": "img_v3_02e1_33890022-55bc-4a73-a2ee-4f138577541g",
        "d": "darkwavinghand_v1 挥手"
      },
      {
        "k": "img_v3_02e1_64d26800-701c-40b2-907b-92bad5ac2d4g",
        "d": "darkyouarethebest_v1 送你小红花"
      },
      {
        "k": "img_v3_02e1_92a824f6-75db-4d33-9b77-f5ebf991283g",
        "d": "delighted_v1 愉快"
      },
      {
        "k": "img_v3_02e1_ba9cb1cf-f055-461e-b36f-a0d94ed25eeg",
        "d": "detergent 去污粉"
      },
      {
        "k": "img_v3_02e1_69858ee6-521c-4933-980d-a18a91c9424g",
        "d": "dizzy 晕"
      },
      {
        "k": "img_v3_02e1_bd2f96f0-c989-4bfd-80da-bed0f289594g",
        "d": "done 完成"
      },
      {
        "k": "img_v3_02e1_2ff397be-086f-4e93-9faf-8cde5f98909g",
        "d": "donnotgo 紫薇别走"
      },
      {
        "k": "img_v3_02e1_01a6e0b3-8b22-4d25-b6b5-e20379198f3g",
        "d": "drool 爱慕"
      },
      {
        "k": "img_v3_02e1_9f5a5c60-2c28-4ab4-ac98-0cb6beec7d1g",
        "d": "drowsy 困"
      },
      {
        "k": "img_v3_02e1_15f22dbc-e757-4f17-9a94-a31a6c89761g",
        "d": "drumstick 鸡腿"
      },
      {
        "k": "img_v3_02e1_b35b9f41-dc57-4163-b8d2-05c98f23667g",
        "d": "dull 呆无辜"
      },
      {
        "k": "img_v3_02e1_1d772459-d139-40ee-8ed4-6de4284bdacg",
        "d": "dullstare 凝视"
      },
      {
        "k": "img_v3_02e1_bc1490cb-c158-4fe4-a9e1-5a5910acea0g",
        "d": "eating 吃瓜群众"
      },
      {
        "k": "img_v3_02e1_941f2814-d9aa-4326-9b51-a4f90befda5g",
        "d": "eatingfood_v2 吃饭"
      },
      {
        "k": "img_v3_02e1_d414517c-8482-42b7-bc8b-b6edf6d0f2bg",
        "d": "eighteen 18禁"
      },
      {
        "k": "img_v3_02e1_fd72bf35-db09-4f79-b123-687bfb5d56fg",
        "d": "embarrassed 尬笑"
      },
      {
        "k": "img_v3_02e1_282e620e-f64f-4e0d-8c15-4bc58c45ca6g",
        "d": "enough 我想静静"
      },
      {
        "k": "img_v3_02e1_9d2ea845-e345-476b-8bfe-cd2c2e336e5g",
        "d": "errr 黑线"
      },
      {
        "k": "img_v3_02e1_f9e4d6c5-e7c1-43d8-8d10-4c49ad66720g",
        "d": "eyesclosed 不看"
      },
      {
        "k": "img_v3_02e1_7a3a0bfb-b2e8-4e83-8e05-502b6f8e1deg",
        "d": "facepalm 捂脸"
      },
      {
        "k": "img_v3_02e1_7fb2e75b-4218-4cf3-a4b7-e3900723d7fg",
        "d": "fighton_v2 加油"
      },
      {
        "k": "img_v3_02e1_95a58a95-da4d-437f-9fec-7525857bcdbg",
        "d": "fingerheart_v2 比心"
      }
    ]
  }
];
