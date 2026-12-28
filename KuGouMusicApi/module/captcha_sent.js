// 手机验证码发送
module.exports = (params, useAxios) => {
  const dataMap = {
    businessid: 5,
    mobile: `${params?.mobile}`,
    plat: 3,
  };

  return useAxios({
    baseURL: 'http://login.user.kugou.com',
    url: '/v7/send_mobile_code',
    method: 'POST',
    data: dataMap,
    encryptType: 'android',
    // 验证码请求只继承设备，不附带旧账号的登录凭证。
    cookie: {
      KUGOU_API_MID: params?.cookie?.KUGOU_API_MID,
      KUGOU_API_WEBGL: params?.cookie?.KUGOU_API_WEBGL,
      dfid: params?.cookie?.dfid,
    },
  });
};
