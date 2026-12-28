const { srcappid, appid } = require('../util');
const { liteAppid } = require('../util/config.json');

// 酷狗二维码状态检测
// 0 为二维码过期，1 为等待扫码，2 为待确认，4 为授权登录成功（4 状态码下会返回 token）
module.exports = (params, useAxios) => {
  return new Promise((resolve, reject) => {
    useAxios({
      baseURL: 'https://login-user.kugou.com',
      url: '/v2/get_userinfo_qrcode',
      method: 'GET',
      platform: params?.platform === 'lite' ? 'lite' : undefined,
      params: {
        plat: 4,
        appid: params?.platform === 'lite' ? liteAppid : appid,
        srcappid,
        qrcode: params?.key,
        dev: params?.cookie?.KUGOU_API_DEV,
      },
      encryptType: 'web',
      cookie: params?.cookie || {},
    })
      .then((resp) => {
        if (resp.body?.data?.status == 4) {
          resp.cookie.push(`token=${resp.body?.data?.token}`);
          resp.cookie.push(`userid=${resp.body?.data?.userid}`);
        }
        resolve(resp);
      })
      .catch((e) => reject(e));
  });
};
