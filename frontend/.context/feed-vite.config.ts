import {mergeConfig} from 'vite';
import existing from '../vite.config';
export default mergeConfig(existing({command:'serve',mode:'development'}),{
 server:{host:'127.0.0.1',port:19406,strictPort:true,fs:{allow:['/home/tinycloud/github/tinycloud-dev']},proxy:{'/__node':{target:'http://127.0.0.1:19404',changeOrigin:true,rewrite:(path:string)=>path.replace(/^\/__node/,'')}}},
 optimizeDeps:{exclude:['@tinycloud/sdk-services/feed']}
});
