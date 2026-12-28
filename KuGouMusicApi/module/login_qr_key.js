const { srcappid, appid } = require('../util');
const { liteAppid } = require('../util/config.json');

// 二维码 key 生成接口
module.exports = (params, useAxios) => {
  return useAxios({
    baseURL: 'https://login-user.kugou.com',
    url: '/v2/qrcode',
    method: 'GET',
    platform: params?.platform === 'lite' ? 'lite' : undefined,
    params: {
      appid: params?.type === 'web' ? 1014 : 1001,
      type: 1,
      plat: 4,
      qrcode_txt: `https://h5.kugou.com/apps/loginQRCode/html/index.html?appid=${params?.platform === 'lite' ? liteAppid : appid}&`,
      srcappid,
    },
    encryptType: 'web',
    cookie: params?.cookie || {},
  });
};
